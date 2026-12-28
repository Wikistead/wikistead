import { storedSessionCount } from './helpers/stored-sessions.js'
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { provisionTenant } from '../auth/provisioning.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SLUG = `stt-${STAMP}`
const HOST = `${SLUG}.localhost`
const SLUG_B = `stt-b-${STAMP}`
const HOST_B = `${SLUG_B}.localhost`
const ADMIN_SUB = `stt-admin-${STAMP}`
const ADMIN2_SUB = `stt-admin2-${STAMP}`
const MEMBER_SUB = `stt-member-${STAMP}`
const ADMIN_B_SUB = `stt-admin-b-${STAMP}`
const CLIENT_ID = 'wikistead-signin-test'
const EXT = `338-ext-${STAMP}`
const EXT_EMAIL = `338-ext-${STAMP}@e2e.test`

let app: FastifyInstance
let issuer: TestIssuer
let valkey: IORedis
let tenantId = ''
let tenantB = ''
let connId = ''
let adminCookie = ''
let admin2Cookie = ''
let memberCookie = ''
let adminBCookie = ''

const H = (host: string, cookie: string) => ({ host, cookie, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' })

async function sessionCookie(t: string, sub: string): Promise<string> {
  return `${SESSION_COOKIE}=${await createSession({ tenantId: t, sub, role: 'member', door: 'federated' })}`
}
const sessionCount = storedSessionCount
const memberRows = async (t: string, sub: string) => (await admin<{ sub: string }[]>`SELECT sub FROM members WHERE tenant_id = ${t} AND sub = ${sub}`).length

beforeAll(async () => {
  issuer = await startTestIssuer({ clientId: CLIENT_ID })
  valkey = new IORedis(TEST_VALKEY_URL)
  const t = await provisionTenant(fgaClient, { slug: SLUG, admin: { sub: ADMIN_SUB } })
  tenantId = t.tenantId
  const tb = await provisionTenant(fgaClient, { slug: SLUG_B, admin: { sub: ADMIN_B_SUB } })
  tenantB = tb.tenantId
  // A second admin and a plain member in tenant A (FGA is the authority, and the row is the member list).
  for (const [sub, rel] of [[ADMIN2_SUB, 'admin'], [MEMBER_SUB, 'member']] as const) {
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenantId}, ${sub}, ${`${sub}@e2e.test`}, ${rel === 'admin' ? 'admin' : 'member'}) ON CONFLICT DO NOTHING`
    await writeTuples(fgaClient, [{ user: `user:${sub}`, relation: 'member', object: `tenant:${tenantId}` }, ...(rel === 'admin' ? [{ user: `user:${sub}`, relation: 'admin', object: `tenant:${tenantId}` }] : [])])
  }
  // The connection under test is off: tests run before a connection is enabled.
  connId = randomUUID()
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, trust_groups, label, subject_prefix)
    VALUES (${connId}, ${tenantId}, ${issuer.url}, ${CLIENT_ID}, NULL, 'openid email profile', ${`http://${HOST}/auth/callback`}, false, 0, false, 'Test IdP', NULL)`
  // 'open' enrolment: a real sign-in would enrol this subject and take a seat, which a test must avoid.
  await admin`INSERT INTO tenant_settings (tenant_id, enroll_policy) VALUES (${tenantId}, 'open')
              ON CONFLICT (tenant_id) DO UPDATE SET enroll_policy = 'open'`
  adminCookie = await sessionCookie(tenantId, ADMIN_SUB)
  admin2Cookie = await sessionCookie(tenantId, ADMIN2_SUB)
  memberCookie = await sessionCookie(tenantId, MEMBER_SUB)
  adminBCookie = await sessionCookie(tenantB, ADMIN_B_SUB)
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  for (const t of [tenantId, tenantB]) {
    await admin`DELETE FROM members WHERE tenant_id = ${t}`.catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${t}`.catch(() => {})
  }
  await valkey.quit()
  await app.close()
  await issuer.close()
  await admin.end()
  await pool.end()
}, 60_000)

async function start(host: string, cookie: string, id: string) {
  return app.inject({ method: 'POST', url: `/admin/connections/${id}/test-sign-in`, headers: H(host, cookie), payload: {} })
}

/** Start as `cookie`, let the IdP answer, and return the callback URL it sent the browser to. */
async function idpCallbackUrl(host: string, cookie: string, id: string): Promise<string> {
  const s = await start(host, cookie, id)
  expect(s.statusCode, s.body).toBe(200)
  const authRes = await fetch(s.json().url as string, { redirect: 'manual' })
  const u = new URL(authRes.headers.get('location')!)
  return u.pathname + u.search
}
const callback = (host: string, url: string, cookie?: string) =>
  app.inject({ method: 'GET', url, headers: { host, ...(cookie ? { cookie } : {}) } })

describe('who may start a test sign-in', () => {
  it('a plain member is refused (403) and no IdP URL is minted', async () => {
    const res = await start(HOST, memberCookie, connId)
    expect(res.statusCode).toBe(403)
    expect(res.body).not.toContain('/authorize')
  })

  it('returns 404 to an admin of another tenant', async () => {
    const res = await start(HOST_B, adminBCookie, connId)
    expect(res.statusCode).toBe(404)
  })
})

describe('a test creates nothing and shows the claims', () => {
  it('creates no session, member or seat, and reports what would happen', async () => {
    issuer.setSubject(EXT, { email: EXT_EMAIL, name: 'Test Person', groups: ['eng'] })
    const before = await sessionCount(tenantId, ADMIN_SUB)
    const url = await idpCallbackUrl(HOST, adminCookie, connId)
    const res = await callback(HOST, url, adminCookie)
    expect(res.statusCode).toBe(302)
    expect(String(res.headers.location)).toMatch(/^\/admin\/auth\/test-result\/[A-Za-z0-9_-]+$/)
    expect(String(res.headers['set-cookie'] ?? ''), 'no session cookie is set by a test').not.toContain(`${SESSION_COOKIE}=`)
    expect(await memberRows(tenantId, EXT), 'no member row for the tested identity (the policy is open)').toBe(0)
    const fgaMember = await fgaClient.check({ user: `user:${EXT}`, relation: 'member', object: `tenant:${tenantId}` })
    expect(fgaMember.allowed, 'no membership tuple').toBeFalsy()
    expect(await sessionCount(tenantId, ADMIN_SUB), 'the admin gained no session').toBe(before)
    expect(await sessionCount(tenantId, EXT), 'the tested identity has no session').toBe(0)

    const id = String(res.headers.location).split('/').pop()!
    const r = await app.inject({ method: 'GET', url: `/admin/sign-in-tests/${id}`, headers: H(HOST, adminCookie) })
    expect(r.statusCode).toBe(200)
    const body = r.json()
    expect(body.ok).toBe(true)
    expect(body.connectionName).toBe('Test IdP')
    expect(body.claims).toMatchObject({
      sub: EXT, email: EXT_EMAIL, emailVerified: true, name: 'Test Person', groups: ['eng'], groupsTrusted: false,
      memberSub: EXT, match: { kind: 'auto_enrol' },
    })
    // No tokens, code, state or binding fields in the result.
    for (const word of ['id_token', 'access_token', 'test-access', 'code-', 'sidHash', 'adminSub', 'nonce', 'codeVerifier']) {
      expect(r.body, word).not.toContain(word)
    }
    const [row] = await admin<{ last_test_succeeded_at: Date | null }[]>`SELECT last_test_succeeded_at FROM tenant_oidc WHERE id = ${connId}`
    expect(row?.last_test_succeeded_at, 'last successful test should be recorded').toBeTruthy()
    const list = await app.inject({ method: 'GET', url: '/admin/connections', headers: H(HOST, adminCookie) })
    expect(list.json().find((c: { id: string }) => c.id === connId)?.lastTestSucceededAt).toBeTruthy()
  }, 60_000)

  it('creates nothing on an enabled connection either', async () => {
    await admin`UPDATE tenant_oidc SET enabled = true WHERE id = ${connId}`
    try {
      const ext = `${EXT}-enabled`
      issuer.setSubject(ext, { email: `enabled-${EXT_EMAIL}` })
      const url = await idpCallbackUrl(HOST, adminCookie, connId)
      const res = await callback(HOST, url, adminCookie)
      expect(String(res.headers.location)).toMatch(/^\/admin\/auth\/test-result\//)
      expect(String(res.headers['set-cookie'] ?? '')).not.toContain(`${SESSION_COOKIE}=`)
      expect(await memberRows(tenantId, ext), 'no seat taken').toBe(0)
      expect(await sessionCount(tenantId, ext)).toBe(0)
    } finally {
      await admin`UPDATE tenant_oidc SET enabled = false WHERE id = ${connId}`
    }
  }, 60_000)

  it('the identity of an existing member reads as that member', async () => {
    issuer.setSubject(MEMBER_SUB, { email: `${MEMBER_SUB}@e2e.test` })
    const before = await sessionCount(tenantId, MEMBER_SUB)
    const url = await idpCallbackUrl(HOST, adminCookie, connId)
    const res = await callback(HOST, url, adminCookie)
    const id = String(res.headers.location).split('/').pop()!
    const r = await app.inject({ method: 'GET', url: `/admin/sign-in-tests/${id}`, headers: H(HOST, adminCookie) })
    expect(r.json().claims.match).toMatchObject({ kind: 'member', email: `${MEMBER_SUB}@e2e.test`, deactivated: false })
    expect(await sessionCount(tenantId, MEMBER_SUB), 'the member gained no session').toBe(before)
  }, 60_000)

  it('shows the IdP\'s error for a failed test and records no success', async () => {
    await admin`UPDATE tenant_oidc SET last_test_succeeded_at = NULL WHERE id = ${connId}`
    const s = await start(HOST, adminCookie, connId)
    const state = new URL(s.json().url).searchParams.get('state')!
    const res = await callback(HOST, `/auth/callback?state=${encodeURIComponent(state)}&error=access_denied&error_description=User%20cancelled`, adminCookie)
    const id = String(res.headers.location).split('/').pop()!
    const r = (await app.inject({ method: 'GET', url: `/admin/sign-in-tests/${id}`, headers: H(HOST, adminCookie) })).json()
    expect(r.ok).toBe(false)
    expect(r.error).toBe('access_denied: User cancelled')
    expect(r.claims).toBeNull()
    const [row] = await admin<{ last_test_succeeded_at: Date | null }[]>`SELECT last_test_succeeded_at FROM tenant_oidc WHERE id = ${connId}`
    expect(row?.last_test_succeeded_at).toBeNull()
  }, 60_000)
})

describe('the marker is bound server-side', () => {
  it('cannot be replayed', async () => {
    issuer.setSubject(EXT, { email: EXT_EMAIL })
    const url = await idpCallbackUrl(HOST, adminCookie, connId)
    expect((await callback(HOST, url, adminCookie)).statusCode).toBe(302)
    const again = await callback(HOST, url, adminCookie)
    expect(again.statusCode).toBe(400)
    expect(again.json()).toMatchObject({ error: 'invalid login state' })
  }, 60_000)

  it('is rejected without the original session and is spent by the attempt', async () => {
    issuer.setSubject(EXT, { email: EXT_EMAIL })
    const url = await idpCallbackUrl(HOST, adminCookie, connId)
    const bare = await callback(HOST, url)
    expect(bare.statusCode).toBe(400)
    expect(String(bare.headers['set-cookie'] ?? '')).not.toContain(`${SESSION_COOKIE}=`)
    expect(await memberRows(tenantId, EXT)).toBe(0)
    expect((await callback(HOST, url, adminCookie)).statusCode, 'consumed by the failed attempt').toBe(400)
  }, 60_000)

  it('is rejected in another admin\'s session', async () => {
    const url = await idpCallbackUrl(HOST, adminCookie, connId)
    expect((await callback(HOST, url, admin2Cookie)).statusCode).toBe(400)
  }, 60_000)

  it('is rejected in a second session of the same admin', async () => {
    const other = await sessionCookie(tenantId, ADMIN_SUB)
    const url = await idpCallbackUrl(HOST, adminCookie, connId)
    expect((await callback(HOST, url, other)).statusCode).toBe(400)
  }, 60_000)

  it('is an unknown state on another tenant\'s host', async () => {
    const url = await idpCallbackUrl(HOST, adminCookie, connId)
    expect((await callback(HOST_B, url, adminBCookie)).statusCode).toBe(400)
  }, 60_000)

  it('is rejected once the admin loses manage_connections', async () => {
    const demoted = `stt-demoted-${STAMP}`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenantId}, ${demoted}, ${`${demoted}@e2e.test`}, 'admin') ON CONFLICT DO NOTHING`
    await writeTuples(fgaClient, [{ user: `user:${demoted}`, relation: 'member', object: `tenant:${tenantId}` }, { user: `user:${demoted}`, relation: 'admin', object: `tenant:${tenantId}` }])
    const c = await sessionCookie(tenantId, demoted)
    const url = await idpCallbackUrl(HOST, c, connId)
    await deleteTuples(fgaClient, [{ user: `user:${demoted}`, relation: 'admin', object: `tenant:${tenantId}` }])
    expect((await callback(HOST, url, c)).statusCode).toBe(400)
  }, 60_000)
})

describe('only the starting session can read the result', () => {
  let id = ''
  beforeAll(async () => {
    issuer.setSubject(EXT, { email: EXT_EMAIL })
    const url = await idpCallbackUrl(HOST, adminCookie, connId)
    id = String((await callback(HOST, url, adminCookie)).headers.location).split('/').pop()!
  }, 60_000)

  it('another admin of the same tenant gets 404', async () => {
    expect((await app.inject({ method: 'GET', url: `/admin/sign-in-tests/${id}`, headers: H(HOST, admin2Cookie) })).statusCode).toBe(404)
  })
  it('the same admin in another session gets 404', async () => {
    const other = await sessionCookie(tenantId, ADMIN_SUB)
    expect((await app.inject({ method: 'GET', url: `/admin/sign-in-tests/${id}`, headers: H(HOST, other) })).statusCode).toBe(404)
  })
  it('another tenant\'s admin, on their own host: 404', async () => {
    expect((await app.inject({ method: 'GET', url: `/admin/sign-in-tests/${id}`, headers: H(HOST_B, adminBCookie) })).statusCode).toBe(404)
  })
  it('a plain member gets 403', async () => {
    expect((await app.inject({ method: 'GET', url: `/admin/sign-in-tests/${id}`, headers: H(HOST, memberCookie) })).statusCode).toBe(403)
  })
})
