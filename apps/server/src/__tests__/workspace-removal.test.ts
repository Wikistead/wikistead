// Admins can remove their workspace with a thirty-day grace period. Only an admin of this workspace may
// schedule, read or cancel it, the request needs the typed slug and re-authentication, during the grace
// period writes are refused and reads still work, and restore works only within the period.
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
import { hashPassword } from '../auth/password-hash.js'
import { mintGuestToken } from '@wikistead/auth'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { memberTuples, ensureMembers } from './helpers/membership.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { isFrozenWrite, WORKSPACE_REMOVAL_GRACE_DAYS } from '../routes/workspace-removal.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const PASSWORD = 'correct horse battery staple orchid'
let app: FastifyInstance
let pt: PrivateTenant
let other: PrivateTenant

const removedAt = async (id: string) =>
  (await admin<{ deleted_at: Date | null }[]>`SELECT deleted_at FROM tenants WHERE id = ${id}`)[0]?.deleted_at ?? null
const reset = async () => {
  await admin`UPDATE tenants SET deleted_at = NULL, deletion_requested_by = NULL WHERE id IN (${pt.id}, ${other.id})`
  registry.forget(pt); registry.forget(other)

}
const req = (method: 'GET' | 'POST' | 'DELETE', headers: Record<string, string>, body?: unknown, host = pt.H.host) =>
  app.inject({ method, url: headers.authorization?.startsWith('Bearer wks_') ? '/v1/tenant/removal' : '/tenant/removal', headers: { host, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, payload: body === undefined ? undefined : JSON.stringify(body) })

beforeAll(async () => {
  pt = await privateTenant(admin, 'trmworkspace')
  other = await privateTenant(admin, 'trmworkspaceb')
  // dev-user (this suite's admin) gets a password so it can re-authenticate.
  const hash = await hashPassword(PASSWORD)
  await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
              VALUES (${pt.id}, 'dev-user', 'dev-user@trmworkspace.test', ${hash})
              ON CONFLICT (tenant_id, member_sub) DO UPDATE SET password_hash = EXCLUDED.password_hash`
  app = await buildApp(); await app.ready()
}, 30_000)
afterEach(reset)
afterAll(async () => {
  await reset().catch(() => {})
  await app.close(); await valkey.quit()
  await admin`DELETE FROM local_credentials WHERE tenant_id = ${pt.id}`.catch(() => {})
  await pt.dispose().catch(() => {}); await other.dispose().catch(() => {})
  await admin.end(); await pool.end()
}, 30_000)

const dev = () => ({ authorization: pt.AUTH.authorization })
const confirm = { confirmSlug: 'trmworkspace', password: PASSWORD }

describe('isFrozenWrite', () => {
  it('treats non-reads as writes except sign-in and the removal resource', () => {
    expect(isFrozenWrite('GET', '/pages/x')).toBe(false)
    expect(isFrozenWrite('HEAD', '/pages/x')).toBe(false)
    expect(isFrozenWrite('POST', '/pages')).toBe(true)
    expect(isFrozenWrite('PATCH', '/tenant/abuse-filter')).toBe(true)
    expect(isFrozenWrite('DELETE', '/tenant/removal')).toBe(false)
    expect(isFrozenWrite('DELETE', '/tenant/removal?x=1')).toBe(false)
    expect(isFrozenWrite('POST', '/auth/local/login')).toBe(false)
    expect(isFrozenWrite('DELETE', '/tenant/removal-extra')).toBe(true)
  })
})

describe('who may schedule a removal', () => {
  it('a non-admin member is 403 on read, request and cancel, and nothing is scheduled', async () => {
    await ensureMembers(pt.id, ['rmworkspace-member'])
    const sid = await createSession(valkey, { tenantId: pt.id, sub: 'rmworkspace-member' })
    const cookie = { cookie: `${SESSION_COOKIE}=${sid}` }
    expect((await req('GET', cookie)).statusCode).toBe(403)
    expect((await req('POST', cookie, { confirmSlug: 'trmworkspace' })).statusCode).toBe(403)
    expect((await req('DELETE', cookie)).statusCode).toBe(403)
    expect(await removedAt(pt.id)).toBeNull()
    await deleteTuples(fgaClient, memberTuples(pt.id, ['rmworkspace-member'])).catch(() => {})
  })

  it('a guest share token can never schedule a removal', async () => {
    const token = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 600 }, {
      tenantId: pt.id, shareLinkId: '00000000-0000-0000-0000-000000001219', resource: { type: 'page', id: '00000000-0000-0000-0000-000000001219' },
      capability: 'edit', anonId: 'anon:000000001219',
    })
    const r = await req('POST', { authorization: `Bearer ${token}` }, confirm)
    expect([401, 403, 404]).toContain(r.statusCode)
    expect(await removedAt(pt.id)).toBeNull()
  })

  it('a session from another workspace is refused at this workspace, and neither row moves', async () => {
    const sid = await createSession(valkey, { tenantId: other.id, sub: 'dev-user' }) // admin of the other tenant
    const r = await req('POST', { cookie: `${SESSION_COOKIE}=${sid}` }, confirm)
    expect(r.statusCode).toBe(401)
    expect(await removedAt(pt.id)).toBeNull()
    expect(await removedAt(other.id)).toBeNull()
  })

  // The paid-plan-ended notice follows the same rules: members, other workspaces and API keys cannot
  // dismiss it.
  it('only an admin of this workspace can dismiss the paid-plan-ended notice', async () => {
    const noticeAt = async (id: string) => (await admin<{ at: Date | null }[]>`SELECT removal_plan_ended_at AS at FROM tenants WHERE id = ${id}`)[0]?.at ?? null
    const dismiss = (headers: Record<string, string>, host = pt.H.host) => app.inject({
      method: 'DELETE', url: headers.authorization?.startsWith('Bearer wks_') ? '/v1/tenant/removal/plan-notice' : '/tenant/removal/plan-notice', headers: { host, ...headers },
    })
    await admin`UPDATE tenants SET removal_plan_ended_at = now() WHERE id IN (${pt.id}, ${other.id})`
    try {
      await ensureMembers(pt.id, ['rmworkspaceb-member'])
      const member = await createSession(valkey, { tenantId: pt.id, sub: 'rmworkspaceb-member' })
      expect((await dismiss({ cookie: `${SESSION_COOKIE}=${member}` })).statusCode).toBe(403)
      expect(await noticeAt(pt.id), 'a member dismissed it').not.toBeNull()
      const elsewhere = await createSession(valkey, { tenantId: other.id, sub: 'dev-user' }) // admin of the other tenant
      expect((await dismiss({ cookie: `${SESSION_COOKIE}=${elsewhere}` })).statusCode).toBe(401)
      expect(await noticeAt(pt.id)).not.toBeNull()
      expect((await dismiss(dev())).statusCode).toBe(204)
      expect(await noticeAt(pt.id)).toBeNull()
      expect(await noticeAt(other.id), 'another workspace was touched').not.toBeNull()
    } finally {
      await admin`UPDATE tenants SET removal_plan_ended_at = NULL WHERE id IN (${pt.id}, ${other.id})`
      await deleteTuples(fgaClient, memberTuples(pt.id, ['rmworkspaceb-member'])).catch(() => {})
    }
  })

  it('an admin request only ever marks the workspace the Host names', async () => {
    expect((await req('POST', dev(), confirm)).statusCode).toBe(202)
    expect(await removedAt(pt.id)).not.toBeNull()
    expect(await removedAt(other.id), 'another workspace was marked').toBeNull()
  })
})

describe('API keys cannot reach the removal resource', () => {
  // The key belongs to an admin and sends the right slug and password, so only the session-only check
  // in app.ts refuses it. Assert on `code`: a narrowed key already gets 403 `narrowed_key` here.
  const apiKey = async (capabilities: string[] | null): Promise<string> => {
    const prefix = randomBytes(6).toString('base64url')
    const plaintext = `wks_${prefix}_${randomBytes(24).toString('base64url')}`
    await admin`
      INSERT INTO api_keys (tenant_id, owner_user_id, name, key_prefix, key_hash, scope, capabilities)
      VALUES (${pt.id}, 'dev-user', ${`rmworkspace-${randomBytes(3).toString('hex')}`}, ${`wks_${prefix}`},
              ${createHash('sha256').update(plaintext).digest('hex')}, 'write', ${capabilities})`
    return plaintext
  }
  afterAll(async () => { await admin`DELETE FROM api_keys WHERE tenant_id = ${pt.id} AND name LIKE 'rmworkspace-%'`.catch(() => {}) })

  for (const [how, caps] of [
    ['a narrowed key', ['view', 'edit', 'publish', 'delete', 'comment', 'manage']],
    ['an unnarrowed write key', null],
  ] as const) {
    it(`${how} is refused on read, request and cancel, and nothing is scheduled`, async () => {
      const auth = { authorization: `Bearer ${await apiKey(caps as string[] | null)}` }
      for (const [method, body] of [['GET', undefined], ['POST', confirm], ['DELETE', undefined]] as const) {
        const r = await req(method, auth, body)
        expect(r.statusCode, `${method}: ${r.body}`).toBe(403)
        expect(r.json().code, `${method}: refused by the session-only rule`).toBe('session_only')
      }
      // Dismissing the paid-plan-ended notice is the same surface.
      const n = await app.inject({ method: 'DELETE', url: '/v1/tenant/removal/plan-notice', headers: { host: pt.H.host, ...auth } })
      expect(n.statusCode, n.body).toBe(403)
      expect(n.json().code).toBe('session_only')
      expect(await removedAt(pt.id)).toBeNull()
    })
  }

  it('still lets the signed-in admin reach it', async () => {
    // Confirms the refusal above is not refusing everyone.
    expect((await req('GET', dev())).statusCode).toBe(200)
  })
})

describe('the request needs the typed name and a re-authentication', () => {
  it('a wrong or missing slug is 400 and schedules nothing', async () => {
    expect((await req('POST', dev(), { confirmSlug: 'trmworkspaceb', password: PASSWORD })).json().code).toBe('confirm_mismatch')
    expect((await req('POST', dev(), { password: PASSWORD })).statusCode).toBe(400)
    expect(await removedAt(pt.id)).toBeNull()
  })
  it('a session without a proof, or with a wrong password, is 401', async () => {
    expect((await req('POST', dev(), { confirmSlug: 'trmworkspace' })).json().code).toBe('reauth_required')
    expect((await req('POST', dev(), { confirmSlug: 'trmworkspace', password: 'wrong' })).statusCode).toBe(401)
    expect(await removedAt(pt.id)).toBeNull()
  })
  it('a second request while one is open is 409', async () => {
    expect((await req('POST', dev(), confirm)).statusCode).toBe(202)
    expect((await req('POST', dev(), confirm)).json().code).toBe('removal_already_scheduled')
  })
})

describe('the grace period', () => {
  it('reports the purge date, freezes writes, keeps reads open, and restores', async () => {
    const r = await req('POST', dev(), confirm)
    expect(r.statusCode).toBe(202)
    const body = r.json() as { scheduled: boolean; requestedBy: string; purgeAfter: string; requestedAt: string }
    expect(body.scheduled).toBe(true)
    expect(body.requestedBy).toBe('dev-user')
    expect(new Date(body.purgeAfter).getTime() - new Date(body.requestedAt).getTime()).toBe(WORKSPACE_REMOVAL_GRACE_DAYS * 86_400_000)

    const write = await app.inject({ method: 'PATCH', url: '/admin/abuse-filter', headers: { ...pt.H }, payload: JSON.stringify({ shrinkRatio: 0.5, bannedWords: [] }) })
    expect(write.statusCode, 'writes should be refused').toBe(423)
    expect(write.json().code).toBe('workspace_removal_pending')
    const read = await app.inject({ method: 'GET', url: '/admin/abuse-filter', headers: pt.AUTH })
    expect(read.statusCode, 'reads should stay open for export').toBe(200)
    expect((await req('GET', dev())).json().scheduled).toBe(true)

    // The other workspace is untouched by this one's freeze.
    const otherWrite = await app.inject({ method: 'PATCH', url: '/admin/abuse-filter', headers: { ...other.H }, payload: JSON.stringify({ shrinkRatio: 0.5, bannedWords: [] }) })
    expect(otherWrite.statusCode).toBe(200)

    const restored = await req('DELETE', dev())
    expect(restored.statusCode).toBe(200)
    expect(await removedAt(pt.id)).toBeNull()
    const after = await app.inject({ method: 'PATCH', url: '/admin/abuse-filter', headers: { ...pt.H }, payload: JSON.stringify({ shrinkRatio: 0.5, bannedWords: [] }) })
    expect(after.statusCode, 'writes should work after restore').toBe(200)
  })

  it('restore is refused once the grace period has ended', async () => {
    await admin`UPDATE tenants SET deleted_at = now() - make_interval(days => ${WORKSPACE_REMOVAL_GRACE_DAYS + 1}), deletion_requested_by = 'dev-user' WHERE id = ${pt.id}`
    registry.forget(pt)
    expect((await req('DELETE', dev())).statusCode).toBe(410)
    expect(await removedAt(pt.id)).not.toBeNull()
  })

  it('cancelling when nothing is scheduled is 409', async () => {
    expect((await req('DELETE', dev())).json().code).toBe('removal_not_scheduled')
  })
})
