// The not-a-member refusal, through the real login and callback round trip. Only the signed-in browser
// learns the asserted address, via an HttpOnly cookie scoped to the notice route.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples } from '@wikistead/authz'
import { provisionTenant } from '../auth/provisioning.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SLUG = `notmember-${STAMP}`
const HOST = `${SLUG}.localhost`
const SLUG_B = `notmember-b-${STAMP}`
const HOST_B = `${SLUG_B}.localhost`
const CLIENT_ID = 'wikistead-not-member'
const OUTSIDER = `338-outsider-${STAMP}`
const OUTSIDER_EMAIL = `338-outsider-${STAMP}@other.test`
const FROZEN = `338-frozen-${STAMP}`

let app: FastifyInstance
let issuer: TestIssuer
let tenantId = ''
let tenantB = ''
let connId = ''

beforeAll(async () => {
  issuer = await startTestIssuer({ clientId: CLIENT_ID })
  tenantId = (await provisionTenant(fgaClient, { slug: SLUG, admin: { sub: `notmember-admin-${STAMP}` } })).tenantId
  tenantB = (await provisionTenant(fgaClient, { slug: SLUG_B, admin: { sub: `notmember-admin-b-${STAMP}` } })).tenantId
  await admin`INSERT INTO tenant_settings (tenant_id, enroll_policy) VALUES (${tenantId}, 'invite_only')
              ON CONFLICT (tenant_id) DO UPDATE SET enroll_policy = 'invite_only'`
  connId = randomUUID()
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, trust_groups, label)
    VALUES (${connId}, ${tenantId}, ${issuer.url}, ${CLIENT_ID}, NULL, 'openid email profile', ${`http://${HOST}/auth/callback`}, true, 0, true, 'Corp IdP')`
  // Frozen by a plan change: still a member, so the generic error applies.
  await admin`INSERT INTO members (tenant_id, sub, email, role, deactivated_at) VALUES (${tenantId}, ${FROZEN}, ${`${FROZEN}@e2e.test`}, 'member', now())`
  await writeTuples(fgaClient, [{ user: `user:${FROZEN}`, relation: 'member', object: `tenant:${tenantId}` }])
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  for (const t of [tenantId, tenantB]) {
    await admin`DELETE FROM members WHERE tenant_id = ${t}`.catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${t}`.catch(() => {})
  }
  await app.close()
  await issuer.close()
  await admin.end()
  await pool.end()
}, 60_000)

async function signIn(query = `connection=${connId}`) {
  const start = await app.inject({ method: 'GET', url: `/auth/login?${query}`, headers: { host: HOST } })
  expect(start.statusCode).toBe(302)
  const authRes = await fetch(start.headers.location as string, { redirect: 'manual' })
  const u = new URL(authRes.headers.get('location')!)
  return { start, res: await app.inject({ method: 'GET', url: u.pathname + u.search, headers: { host: HOST } }) }
}
const setCookies = (res: { headers: Record<string, unknown> }): string[] =>
  ([] as string[]).concat((res.headers['set-cookie'] as string | string[] | undefined) ?? [])

describe('only the authenticated non-member is told', () => {
  it('returns error=not_member and keeps the address out of the URL', async () => {
    issuer.setSubject(OUTSIDER, { email: OUTSIDER_EMAIL, name: 'Out Sider' })
    const { res } = await signIn()
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/login?error=not_member')
    expect(String(res.headers.location)).not.toContain(OUTSIDER_EMAIL)
    const cookies = setCookies(res)
    expect(cookies.join(';'), 'no session for a non-member').not.toContain(`${SESSION_COOKIE}=`)
    const notice = cookies.find((c) => c.startsWith('wst_login_notice='))
    expect(notice, 'the notice cookie is set').toBeTruthy()
    expect(notice).toMatch(/HttpOnly/i)
    expect(notice).toMatch(/Path=\/auth\/login-notice/)
    expect(notice).not.toContain(OUTSIDER_EMAIL)

    const pair = notice!.split(';')[0]!
    const read = await app.inject({ method: 'GET', url: '/auth/login-notice', headers: { host: HOST, cookie: pair } })
    expect(read.statusCode).toBe(200)
    const body = read.json()
    expect(body.email).toBe(OUTSIDER_EMAIL)
    expect(body.name).toBe('Out Sider')
    const sw = new URL(body.switchAccountUrl, 'http://x')
    expect(sw.pathname).toBe('/auth/login')
    expect(sw.searchParams.get('connection')).toBe(connId)
    expect(sw.searchParams.get('switchAccount')).toBe('1')
    expect(Object.keys(body).sort(), 'nothing beyond what the person\'s own IdP asserted').toEqual(['email', 'name', 'switchAccountUrl'])

    // No cookie: nothing. Another tenant's host with the same cookie: nothing.
    expect((await app.inject({ method: 'GET', url: '/auth/login-notice', headers: { host: HOST } })).statusCode).toBe(404)
    expect((await app.inject({ method: 'GET', url: '/auth/login-notice', headers: { host: HOST_B, cookie: pair } })).statusCode).toBe(404)
    expect((await app.inject({ method: 'GET', url: '/auth/login-notice', headers: { host: HOST, cookie: 'wst_login_notice=made-up' } })).statusCode).toBe(404)
  }, 60_000)

  it('does not report a deactivated member as a non-member', async () => {
    issuer.setSubject(FROZEN, { email: `${FROZEN}@e2e.test` })
    const { res } = await signIn()
    expect(res.headers.location).toBe('/login?error=access')
    expect(setCookies(res).join(';')).not.toContain('wst_login_notice=')
  }, 60_000)

  it('still auto-enrols an eligible identity', async () => {
    await admin`UPDATE tenant_settings SET enroll_policy = 'open' WHERE tenant_id = ${tenantId}`
    try {
      issuer.setSubject(`338-joiner-${STAMP}`, { email: `338-joiner-${STAMP}@e2e.test` })
      const { res } = await signIn()
      expect(res.headers.location).not.toMatch(/error=/)
      expect(setCookies(res).join(';')).toContain(`${SESSION_COOKIE}=`)
    } finally {
      await admin`UPDATE tenant_settings SET enroll_policy = 'invite_only' WHERE tenant_id = ${tenantId}`
    }
  }, 60_000)
})

describe('"sign in with a different account"', () => {
  it('the retry start asks the IdP to prompt again (prompt=login for a non-preset connection)', async () => {
    const start = await app.inject({ method: 'GET', url: `/auth/login?connection=${connId}&switchAccount=1`, headers: { host: HOST } })
    expect(start.statusCode).toBe(302)
    expect(new URL(String(start.headers.location)).searchParams.get('prompt')).toBe('login')
  })
  it('an ordinary start carries no prompt', async () => {
    const start = await app.inject({ method: 'GET', url: `/auth/login?connection=${connId}`, headers: { host: HOST } })
    expect(new URL(String(start.headers.location)).searchParams.get('prompt')).toBeNull()
  })
})
