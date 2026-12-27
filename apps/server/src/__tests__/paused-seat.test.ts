// A seat paused by a plan with fewer seats takes effect on the next request, not at the next sign-in. The
// person may still export their own data, delete their account, leave or sign out.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { createSession, readSession, SESSION_COOKIE } from '../auth/session.js'
import { PAUSED_SEAT_ROUTES } from '../auth/member-hold.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const FROZEN = 'pseat-frozen'
const OTHER = 'pseat-other'
const LEAVER = 'pseat-leaver'
const VIA_GROUP = 'pseat-no-row' // a member in OpenFGA with no members row
let app: FastifyInstance
let A: PrivateTenant
const sid: Record<string, string> = {}

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE'
const as = (sub: string, method: Method, url: string, body?: unknown) => app.inject({
  method, url,
  headers: { host: A.H.host, cookie: `${SESSION_COOKIE}=${sid[sub]}`, 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
})
const pause = (sub: string) => admin`UPDATE members SET deactivated_at = now(), deactivation_reason = 'downgrade_freeze' WHERE tenant_id = ${A.id} AND sub = ${sub}`
const restore = () => admin`UPDATE members SET deactivated_at = NULL, deactivation_reason = NULL, deletion_requested_at = NULL, deletion_due_at = NULL WHERE tenant_id = ${A.id}`
const code = (res: { body: string }) => (JSON.parse(res.body) as { code?: string }).code

beforeAll(async () => {
  A = await privateTenant(admin, 'tpseat')
  for (const sub of [FROZEN, OTHER]) {
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${A.id}, ${sub}, ${`${sub}@tpseat.test`}, 'member') ON CONFLICT DO NOTHING`
  }
  for (const sub of [FROZEN, OTHER, VIA_GROUP]) {
    await writeTuples(fgaClient, [{ user: `user:${sub}`, relation: 'member', object: `tenant:${A.id}` }]).catch(() => {})
    sid[sub] = await createSession(valkey, { tenantId: A.id, sub })
  }
  app = await buildApp()
  await app.ready()
}, 60_000)
beforeEach(async () => { await restore() })
afterAll(async () => {
  for (const sub of [FROZEN, OTHER, VIA_GROUP, LEAVER]) await deleteTuples(fgaClient, [{ user: `user:${sub}`, relation: 'member', object: `tenant:${A.id}` }]).catch(() => {})
  await app.close()
  await A.dispose()
  await valkey.quit(); await admin.end(); await pool.end()
}, 60_000)

const REFUSED: [Method, string, unknown?][] = [
  ['GET', '/spaces'],
  ['POST', '/spaces', { name: 'x' }],
  ['GET', '/pages/none'],
  ['PATCH', '/pages/none', { title: 'x' }],
  ['GET', '/search?q=x'],
  ['POST', '/auth/collab-token', {}],
  ['GET', '/api-keys'],
  ['PATCH', '/me/settings', { emailDigest: false }],
]

describe('a paused seat', () => {
  it('is refused on the next request, for reads and writes, and works again once restored', async () => {
    expect((await as(FROZEN, 'GET', '/spaces')).statusCode).toBe(200)
    await pause(FROZEN)
    for (const [method, url, body] of REFUSED) {
      const res = await as(FROZEN, method, url, body)
      expect([method, url, res.statusCode, code(res)]).toEqual([method, url, 403, 'member_deactivated'])
    }
    await restore()
    expect((await as(FROZEN, 'GET', '/spaces')).statusCode).toBe(200) // the same session
  })

  it('is refused by bearer too', async () => {
    expect((await app.inject({ method: 'GET', url: '/spaces', headers: A.AUTH })).statusCode).toBe(200)
    await pause('dev-user')
    const res = await app.inject({ method: 'GET', url: '/spaces', headers: A.AUTH })
    expect([res.statusCode, code(res)]).toEqual([403, 'member_deactivated'])
  })

  it('keeps the routes behind sign-out, export, account deletion and leaving', async () => {
    await pause(FROZEN)
    const me = await as(FROZEN, 'GET', '/auth/me')
    expect(me.statusCode).toBe(200)
    expect(JSON.parse(me.body)).toMatchObject({ sub: FROZEN, deactivated: true })
    for (const route of PAUSED_SEAT_ROUTES) {
      const [method, url] = route.split(' ') as [Method, string]
      expect(app.hasRoute({ method, url }), route).toBe(true)
      if (url === '/auth/logout' || url === '/me/leave') continue // they end the session
      const res = await as(FROZEN, method, url, method === 'POST' ? {} : undefined)
      expect([route, res.statusCode === 403 ? code(res) : 'reached']).toEqual([route, 'reached'])
    }
  })

  it('may leave, and may sign out', async () => {
    const leaver = LEAVER
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${A.id}, ${leaver}, 'pseat-leaver@tpseat.test', 'member')`
    await writeTuples(fgaClient, [{ user: `user:${leaver}`, relation: 'member', object: `tenant:${A.id}` }])
    sid[leaver] = await createSession(valkey, { tenantId: A.id, sub: leaver })
    await pause(leaver)
    expect((await as(leaver, 'POST', '/me/leave')).statusCode).toBe(204)
    expect(await admin`SELECT 1 FROM members WHERE tenant_id = ${A.id} AND sub = ${leaver}`).toHaveLength(0)

    await pause(FROZEN)
    const own = sid[FROZEN]!
    expect((await as(FROZEN, 'POST', '/auth/logout')).statusCode).toBe(204)
    expect(await readSession(valkey, own)).toBeNull()
    sid[FROZEN] = await createSession(valkey, { tenantId: A.id, sub: FROZEN })
  })

  it('does not touch other members, a member with no row, or guests', async () => {
    await pause(FROZEN)
    expect((await as(OTHER, 'GET', '/spaces')).statusCode).toBe(200)
    expect(JSON.parse((await as(OTHER, 'GET', '/auth/me')).body)).toMatchObject({ deactivated: false })
    expect((await as(VIA_GROUP, 'GET', '/spaces')).statusCode).toBe(200)
    const token = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }, { tenantId: A.id, shareLinkId: 'pseat-link', resource: { type: 'page', id: 'none' }, capability: 'view' })
    const guest = await app.inject({ method: 'GET', url: '/pages/none/published', headers: { host: A.H.host, authorization: `Bearer ${token}` } })
    expect(guest.statusCode).toBe(404) // reached the page check
  })

  it('a pending account deletion still allows only its own screen', async () => {
    await admin`UPDATE members SET deletion_requested_at = now(), deletion_due_at = now() + interval '30 days' WHERE tenant_id = ${A.id} AND sub = ${FROZEN}`
    const res = await as(FROZEN, 'GET', '/me/data-export')
    expect([res.statusCode, code(res)]).toEqual([403, 'account_deletion_scheduled'])
    expect((await as(FROZEN, 'GET', '/me/deletion')).statusCode).toBe(200)
  })
})
