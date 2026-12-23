// The removal state read by the page banner. Any signed-in member of this workspace may read the purge
// date and no one else may. API keys cannot, it names no one, and only the Host's workspace is read. A
// write during the window returns 423, which the client shows as the banner.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { randomBytes, createHash } from 'node:crypto'
import { pool } from '../db/pool.js'
import { registry } from '../db/index.js'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { memberTuples, ensureMembers } from './helpers/membership.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { WORKSPACE_REMOVAL_GRACE_DAYS } from '../routes/workspace-removal.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
let app: FastifyInstance
let pt: PrivateTenant
let other: PrivateTenant

const schedule = async (id: string, daysAgo = 2) => {
  await admin`UPDATE tenants SET deleted_at = now() - make_interval(days => ${daysAgo}), deletion_requested_by = 'secret-requester' WHERE id = ${id}`
  registry.forget({ id } as never)
  registry.forget(pt); registry.forget(other)
}
const reset = async () => {
  await admin`UPDATE tenants SET deleted_at = NULL, deletion_requested_by = NULL WHERE id IN (${pt.id}, ${other.id})`
  registry.forget(pt); registry.forget(other)
}
const notice = (headers: Record<string, string>, host = pt.H.host) =>
  app.inject({ method: 'GET', url: '/tenant/removal-notice', headers: { host, ...headers } })

beforeAll(async () => {
  pt = await privateTenant(admin, 'trmnoticeu')
  other = await privateTenant(admin, 'trmnoticev')
  app = await buildApp(); await app.ready()
}, 30_000)
afterEach(reset)
afterAll(async () => {
  await reset().catch(() => {})
  await app.close(); await valkey.quit()
  await pt.dispose().catch(() => {}); await other.dispose().catch(() => {})
  await admin.end(); await pool.end()
}, 30_000)

describe('GET /tenant/removal-notice', () => {
  it('shows a member the schedule and purge date without the requester', async () => {
    await ensureMembers(pt.id, ['rmnotice-member'])
    const sid = await createSession(valkey, { tenantId: pt.id, sub: 'rmnotice-member' })
    const cookie = { cookie: `${SESSION_COOKIE}=${sid}` }
    const before = await notice(cookie)
    expect(before.statusCode).toBe(200)
    expect(before.json()).toEqual({ scheduled: false })

    await schedule(pt.id, 2)
    const during = await notice(cookie)
    expect(during.statusCode).toBe(200)
    const body = during.json()
    expect(Object.keys(body).sort(), 'no requester fields expected').toEqual(['purgeAfter', 'scheduled'])
    expect(body.scheduled).toBe(true)
    const days = (Date.parse(body.purgeAfter) - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(WORKSPACE_REMOVAL_GRACE_DAYS - 2.1)
    expect(days).toBeLessThan(WORKSPACE_REMOVAL_GRACE_DAYS - 1.9)
    expect(JSON.stringify(body)).not.toContain('secret-requester')
    await deleteTuples(fgaClient, memberTuples(pt.id, ['rmnotice-member'])).catch(() => {})
  })

  it('reads only the Host\'s workspace and refuses other workspaces\' sessions', async () => {
    await schedule(other.id, 3)
    const here = await notice({ authorization: pt.AUTH.authorization })
    expect(here.json(), 'this workspace is not scheduled').toEqual({ scheduled: false })
    const sid = await createSession(valkey, { tenantId: other.id, sub: 'dev-user' })
    const crossed = await notice({ cookie: `${SESSION_COOKIE}=${sid}` })
    expect(crossed.statusCode, 'should be 401').toBe(401)
  })

  it('an unauthenticated caller is refused', async () => {
    await schedule(pt.id)
    expect((await notice({})).statusCode).toBe(401)
  })

  it('refuses a guest share token', async () => {
    await schedule(pt.id)
    for (const capability of ['view', 'edit'] as const) {
      const guest = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 600 }, {
        tenantId: pt.id, shareLinkId: '00000000-0000-0000-0000-000000001715', resource: { type: 'page', id: '00000000-0000-0000-0000-000000001715' },
        capability, anonId: 'anon:000000001715',
      })
      const r = await notice({ authorization: `Bearer ${guest}` })
      expect(r.statusCode, `guest ${capability} token`).toBe(401)
      expect(JSON.stringify(r.json())).not.toContain('purgeAfter')
    }
  })

  it('refuses API keys', async () => {
    const prefix = randomBytes(6).toString('base64url')
    const plaintext = `wks_${prefix}_${randomBytes(24).toString('base64url')}`
    await admin`
      INSERT INTO api_keys (tenant_id, owner_user_id, name, key_prefix, key_hash, scope, capabilities)
      VALUES (${pt.id}, 'dev-user', 'rmnotice-notice', ${`wks_${prefix}`}, ${createHash('sha256').update(plaintext).digest('hex')}, 'write', ${null})`
    try {
      const r = await app.inject({ method: 'GET', url: '/v1/tenant/removal-notice', headers: { host: pt.H.host, authorization: `Bearer ${plaintext}` } })
      expect(r.statusCode).toBe(403)
      expect(r.json().code).toBe('session_only')
    } finally {
      await admin`DELETE FROM api_keys WHERE tenant_id = ${pt.id} AND name = 'rmnotice-notice'`.catch(() => {})
    }
  })

  it('returns 423 for writes during the window and keeps the notice readable', async () => {
    await schedule(pt.id)
    const write = await app.inject({ method: 'POST', url: '/pages', headers: { ...pt.H }, payload: JSON.stringify({}) })
    expect(write.statusCode).toBe(423)
    expect(write.json().code).toBe('workspace_removal_pending')
    expect((await notice({ authorization: pt.AUTH.authorization })).json().scheduled).toBe(true)
  })
})
