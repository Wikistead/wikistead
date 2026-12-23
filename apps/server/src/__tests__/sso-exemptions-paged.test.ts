// A boundary row repeats, so none is skipped.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const SUBS = Array.from({ length: 9 }, (_, i) => `ssopaged-${STAMP}-${String(i).padStart(2, '0')}`)
const PAGE = 3
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }

let app: FastifyInstance

const list = (cursor?: string) =>
  app.inject({
    method: 'GET',
    url: `/admin/sso-exemptions?limit=${PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    headers: H,
  })

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  await seatMembers(admin, T, SUBS)
  // One base instant for every row: evaluating `to_timestamp` per statement can cross a second and
  // break the microsecond offsets. Kept as an epoch numeric because the driver drops microseconds.
  const [{ base }] = await admin<{ base: string }[]>`SELECT extract(epoch from date_trunc('second', now()))::text AS base`
  for (const [i, sub] of SUBS.entries()) {
    // Offsets 0,1,2,3,4,5,5,7,8 put the tied pair at positions 6 and 7, across the page boundary for
    // PAGE = 3, which is where a missing `member_sub` tiebreaker would show.
    const offset = i === 6 ? 5 : i
    await admin`
      INSERT INTO sso_exemptions (tenant_id, member_sub, created_by, created_at)
      VALUES (${T}, ${sub}, 'dev-user', to_timestamp(${base}::numeric) + (${offset} || ' microseconds')::interval)
      ON CONFLICT DO NOTHING`
  }
}, 300_000)

afterAll(async () => {
  await admin`DELETE FROM sso_exemptions WHERE tenant_id = ${T} AND member_sub LIKE ${`ssopaged-${STAMP}-%`}`.catch(() => {})
  await unseatMembers(admin, T, SUBS).catch(() => {})
  await app.close(); await pool.end(); await admin.end()
}, 300_000)

const mine = (subs: string[]) => subs.filter((s) => s.startsWith(`ssopaged-${STAMP}-`))

describe('SSO exemption list paging', () => {
  it('does not return every exemption in one response', async () => {
    const res = await list()
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { exemptions: unknown[]; nextCursor: string | null }
    expect(body.exemptions.length).toBe(PAGE)
    expect(body.nextCursor, 'cursor expected').toBeTruthy()
  }, 300_000)

  it('returns every exemption exactly once across pages', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 100; guard++) {
      const res = await list(cursor)
      expect(res.statusCode, res.body).toBe(200)
      const body = res.json() as { exemptions: { memberSub: string }[]; nextCursor: string | null }
      seen.push(...body.exemptions.map((e) => e.memberSub))
      if (!body.nextCursor) break
      cursor = body.nextCursor
    }
    const ours = mine(seen)
    const repeats = ours.filter((s, i) => ours.indexOf(s) !== i)
    expect(repeats, `returned twice: ${[...new Set(repeats)].join(', ')}`).toEqual([])
    expect(new Set(ours).size, `walked ${ours.length} and saw ${new Set(ours).size} of ${SUBS.length}`)
      .toBe(SUBS.length)
    const truth = (await admin<{ member_sub: string }[]>`
      SELECT member_sub FROM sso_exemptions WHERE tenant_id = ${T} AND member_sub LIKE ${`ssopaged-${STAMP}-%`}
       ORDER BY created_at, member_sub`).map((r) => r.member_sub)
    expect(ours, 'order should be preserved').toEqual(truth)
  }, 300_000)

  it('keeps microseconds in the cursor timestamp', async () => {
    const res = await list()
    const body = res.json() as { exemptions: { memberSub: string }[]; nextCursor: string }
    const at = body.nextCursor.slice(0, body.nextCursor.indexOf('|'))
    const lastSub = body.exemptions.at(-1)!.memberSub
    const [row] = await admin<{ same: boolean }[]>`
      SELECT (SELECT created_at FROM sso_exemptions WHERE tenant_id = ${T} AND member_sub = ${lastSub})
             = to_timestamp(${at}::numeric) AS same`
    expect(row!.same, `cursor "${at}" should match its row's timestamp`).toBe(true)
  }, 300_000)

  it('returns counts from the login-methods impact route', async () => {
    // This route reads every member but returns only counts, so it is not an unbounded list.
    const res = await app.inject({ method: 'GET', url: '/admin/login-methods/impact?kinds=any', headers: H })
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['signedOut', 'stance', 'unsatisfied'])
    expect(typeof body.unsatisfied, 'should be a count').toBe('number')
    expect(typeof body.signedOut).toBe('number')
  }, 300_000)
})
