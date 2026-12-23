// The member list cursor keeps microseconds. An ISO string stops at milliseconds, which would repeat
// or skip the row on a page boundary.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { openCursor } from '../pagination-cursor.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import { fgaClient, deleteTuples } from '@wikistead/authz'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const LIKE = `mcursor-%-${STAMP}`
const N = 9
const PAGE = 3

let app: FastifyInstance
let subs: string[] = []

const list = (cursor?: string) =>
  app.inject({
    method: 'GET',
    url: `/members?limit=${PAGE}&q=mcursor-${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' },
  })

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  subs = Array.from({ length: N }, (_, i) => `mcursor-${String(i).padStart(2, '0')}-${STAMP}`)
  await seatMembers(admin, T, subs)
  await ensureMembers(T, subs)
  // Timestamps that differ only below the millisecond, written straight to the column.
  for (const [i, sub] of subs.entries()) {
    // The offset is added in SQL, because passing a timestamp string loses the microseconds.
    await admin`
      UPDATE members
         SET created_at = '2026-03-01 00:00:00+00'::timestamptz + (${i} || ' microseconds')::interval
       WHERE tenant_id = ${T} AND sub = ${sub}`
  }
}, 180_000)

afterAll(async () => {
  const gone = (await admin<{ sub: string }[]>`SELECT sub FROM members WHERE tenant_id = ${T} AND sub LIKE ${LIKE}`)
    .map((r) => r.sub)
  if (gone.length) {
    await deleteTuples(fgaClient, memberTuples(T, gone)).catch(() => {})
    await unseatMembers(admin, T, gone).catch(() => {})
  }
  await app.close(); await admin.end(); await pool.end()
}, 180_000)

describe('the member cursor keeps the microseconds', () => {
  it('walking the pages returns every member exactly once', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page++) {
      const res = await list(cursor)
      expect(res.statusCode, res.body).toBe(200)
      const body = res.json() as { members: { sub: string }[]; nextCursor: string | null }
      seen.push(...body.members.map((m) => m.sub))
      if (!body.nextCursor) break
      cursor = body.nextCursor
    }

    const mine = seen.filter((s) => s.startsWith('mcursor-'))
    const distinct = new Set(mine)
    // Repeats.
    const repeats = mine.filter((s, i) => mine.indexOf(s) !== i)
    expect(repeats, `the walk returned these twice: ${[...new Set(repeats)].join(', ')}`).toEqual([])
    // Misses.
    expect(distinct.size, `walked ${mine.length} rows and saw ${distinct.size} of ${N} members`).toBe(N)
  }, 180_000)

  it('the cursor survives a round trip with its microseconds intact', async () => {
    // The returned cursor must select the same instant when sent back.
    const first = await list()
    const body = first.json() as { members: { sub: string }[]; nextCursor: string | null }
    expect(body.nextCursor, 'fixture must span more than one page').toBeTruthy()

    // Open the sealed token to read the keyset position.
    const raw = openCursor(body.nextCursor!, T, 'members')!
    const at = raw.slice(0, raw.indexOf('|'))
    const lastOnPage = body.members.at(-1)!.sub
    const [row] = await admin<{ same: boolean }[]>`
      SELECT (SELECT created_at FROM members WHERE tenant_id = ${T} AND sub = ${lastOnPage})
             = to_timestamp(${at}::numeric) AS same`
    expect(row!.same, `the cursor "${at}" does not name the instant it came from`).toBe(true)
  }, 180_000)
})
