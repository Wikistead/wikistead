import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { openCursor } from '../pagination-cursor.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const N = 9
const PAGE = 3
const LIKE = `invpage-${STAMP}-%`

let app: FastifyInstance

const list = (cursor?: string) =>
  app.inject({
    method: 'GET',
    url: `/members/invites?limit=${PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' },
  })

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  await admin`DELETE FROM invites WHERE tenant_id = ${T} AND email LIKE ${LIKE}`
  // One base instant for every row, so the microsecond offsets stay adjacent. Passed as an epoch
  // numeric because a timestamp string loses microseconds.
  const [{ base }] = await admin<{ base: string }[]>`SELECT extract(epoch from date_trunc('second', now()))::text AS base`
  for (let i = 0; i < N; i++) {
    // Offsets 8,7,6,6 put the tied pair at descending positions 3 and 4, across the PAGE = 3 boundary.
    const offset = i === 5 ? 6 : i
    await admin`
      INSERT INTO invites (tenant_id, email, role, invited_by, token_hash, status, expires_at, created_at)
      VALUES (${T}, ${`invpage-${STAMP}-${String(i).padStart(2, '0')}@example.test`}, 'member', 'dev-user',
              ${`h-${STAMP}-${i}`}, 'pending', now() + interval '30 days',
              to_timestamp(${base}::numeric) + (${offset} || ' microseconds')::interval)`
  }
}, 300_000)

afterAll(async () => {
  await admin`DELETE FROM invites WHERE tenant_id = ${T} AND email LIKE ${LIKE}`.catch(() => {})
  await app.close(); await pool.end(); await admin.end()
}, 300_000)

const mine = (emails: string[]) => emails.filter((e) => e.startsWith(`invpage-${STAMP}-`))

describe('pending-invitation paging', () => {
  it('one response does not carry every pending invitation', async () => {
    const res = await list()
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { invites: { email: string }[]; nextCursor: string | null }
    expect(body.invites.length).toBe(PAGE)
    expect(body.nextCursor, 'a next cursor is returned').toBeTruthy()
  }, 300_000)

  it('walking the pages returns every invitation exactly once, newest first', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 40; guard++) {
      const res = await list(cursor)
      expect(res.statusCode, res.body).toBe(200)
      const body = res.json() as { invites: { email: string }[]; nextCursor: string | null }
      seen.push(...body.invites.map((i) => i.email))
      if (!body.nextCursor) break
      cursor = body.nextCursor
    }
    const ours = mine(seen)
    const repeats = ours.filter((s, i) => ours.indexOf(s) !== i)
    expect(repeats, `returned twice: ${[...new Set(repeats)].join(', ')}`).toEqual([])
    expect(new Set(ours).size, `walked ${ours.length} and saw ${new Set(ours).size} of ${N}`).toBe(N)
    const truth = (await admin<{ email: string }[]>`
      SELECT email FROM invites WHERE tenant_id = ${T} AND email LIKE ${LIKE}
       ORDER BY created_at DESC, id DESC`).map((r) => r.email)
    expect(ours, 'order is preserved across pages').toEqual(truth)
  }, 300_000)

  it('the cursor names the instant it came from, microseconds included', async () => {
    const res = await list()
    const body = res.json() as { invites: { email: string }[]; nextCursor: string }
    // Open the sealed token to read the keyset position.
    const raw = openCursor(body.nextCursor, T, 'member-invites')!
    const at = raw.slice(0, raw.indexOf('|'))
    const lastEmail = body.invites.at(-1)!.email
    const [row] = await admin<{ same: boolean }[]>`
      SELECT (SELECT created_at FROM invites WHERE tenant_id = ${T} AND email = ${lastEmail})
             = to_timestamp(${at}::numeric) AS same`
    expect(row!.same, `the cursor "${at}" does not name the instant it came from`).toBe(true)
    const [distinct] = await admin<{ n: number }[]>`
      SELECT count(DISTINCT created_at)::int AS n FROM invites WHERE tenant_id = ${T} AND email LIKE ${LIKE}`
    // One pair ties on purpose. Fewer distinct values means microseconds were lost.
    expect(distinct!.n, 'the fixture collapsed to fewer instants').toBe(N - 1)
  }, 300_000)

  it('the response does not contain the cursor column', async () => {
    // `cursor_at` is internal to paging.
    const res = await list()
    const body = res.json() as { invites: Record<string, unknown>[] }
    expect(Object.keys(body.invites[0]!), 'the cursor column leaked into the payload').not.toContain('cursor_at')
    expect(Object.keys(body.invites[0]!), 'a snake_case spelling of it leaked').not.toContain('cursorAt')
  }, 300_000)
})
