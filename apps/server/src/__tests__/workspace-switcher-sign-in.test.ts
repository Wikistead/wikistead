import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { SESSION_COOKIE, createSession, type SessionDoor } from '../auth/session.js'
import { accountHomeUrl } from '../routes/auth.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const ACCT = `wacct_${crypto.randomUUID()}`
const ENV_KEYS = ['PLATFORM_OIDC_ISSUER', 'PLATFORM_OIDC_CLIENT_ID', 'PLATFORM_OIDC_REDIRECT_URI', 'PLATFORM_OIDC_SUBJECT_NAMESPACE', 'LOGIN_METHODS'] as const
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}
// The smallest valid PNG (1x1).
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

let app: FastifyInstance
let issuer: TestIssuer
let A: PrivateTenant
let B: PrivateTenant

const cookie = async (tenantId: string, door: SessionDoor) => `${SESSION_COOKIE}=${await createSession(app.valkey, { tenantId, sub: ACCT, door })}`
const login = (t: PrivateTenant, query: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url: `/auth/login?${query}`, headers: { host: t.H.host, ...headers } })

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  delete process.env.LOGIN_METHODS
  issuer = await startTestIssuer({ clientId: 'wikistead-switcher' })
  A = await privateTenant(admin, `tswitchera${STAMP}`)
  B = await privateTenant(admin, `tswitcherb${STAMP}`)
  process.env.PLATFORM_OIDC_ISSUER = issuer.url
  process.env.PLATFORM_OIDC_CLIENT_ID = 'wikistead-switcher'
  process.env.PLATFORM_OIDC_REDIRECT_URI = `http://${A.H.host}/auth/callback`
  process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE = 'wacct_'
  for (const t of [A, B]) {
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${t.id}, ${ACCT}, ${`acct-switcher-${STAMP}@e2e.test`}, 'member') ON CONFLICT DO NOTHING`
    await writeTuples(fgaClient, [{ user: `user:${ACCT}`, relation: 'member', object: `tenant:${t.id}` }]).catch(() => {})
  }
  app = await buildApp()
  await app.ready()
  // Only A has a logo.
  await app.storageDriver.putObject(`logos/${A.id}/logo-switcher.png`, PNG, 'image/png')
  await admin`DELETE FROM tenant_settings WHERE tenant_id = ${A.id}` // clear this tenant's row first
  await admin`INSERT INTO tenant_settings (tenant_id, logo_key, logo_content_type) VALUES (${A.id}, ${`logos/${A.id}/logo-switcher.png`}, 'image/png')
              ON CONFLICT (tenant_id) DO UPDATE SET logo_key = EXCLUDED.logo_key, logo_content_type = EXCLUDED.logo_content_type`
}, 60_000)

afterAll(async () => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  for (const t of [A, B]) await deleteTuples(fgaClient, [{ user: `user:${ACCT}`, relation: 'member', object: `tenant:${t.id}` }]).catch(() => {})
  await app?.close()
  await A?.dispose(); await B?.dispose()
  await issuer?.close?.()
  await admin.end()
})

describe('platform sign-in session reuse', () => {
  it('reuses an account session of this workspace with a sanitized path', async () => {
    const c = await cookie(A.id, 'account')
    for (const [q, to] of [['connection=platform', '/'], ['connection=platform&returnTo=%2Fp%2Fx', '/p/x'], ['connection=platform&returnTo=%2F%2Fevil.test', '/'],
      ['connection=platform&returnTo=https%3A%2F%2Fevil.test%2F', '/'], ['connection=platform&returnTo=%2F%5Cevil.test', '/']] as const) {
      const res = await login(A, q, { cookie: c })
      expect(res.statusCode, q).toBe(303)
      expect(res.headers.location, q).toBe(to)
    }
    const f = await login(A, 'connection=platform', { cookie: await cookie(A.id, 'account+factor') })
    expect(f.headers.location).toBe('/')
  })

  it('does not reuse other sessions, invitations or account switches', async () => {
    const toIssuer = (res: { statusCode: number; headers: Record<string, unknown> }) => res.statusCode === 302 && String(res.headers.location).startsWith(issuer.url)
    expect(toIssuer(await login(B, 'connection=platform', { cookie: await cookie(A.id, 'account') })), 'session of A on B').toBe(true)
    expect(toIssuer(await login(A, 'connection=platform', { cookie: await cookie(A.id, 'local') })), 'password session').toBe(true)
    expect(toIssuer(await login(A, 'connection=platform', { cookie: await cookie(A.id, 'federated') })), 'IdP session').toBe(true)
    expect(toIssuer(await login(A, 'connection=platform&invite=abc', { cookie: await cookie(A.id, 'account') })), 'invite').toBe(true)
    expect(toIssuer(await login(A, 'connection=platform&switchAccount=1', { cookie: await cookie(A.id, 'account') })), 'switchAccount').toBe(true)
    expect(toIssuer(await login(A, 'connection=platform')), 'no session').toBe(true)
  })
})

describe('"Go to your workspaces"', () => {
  it('includes accountHomeUrl only when the account issuer is configured', async () => {
    const on = await app.inject({ method: 'GET', url: '/auth/login-options', headers: { host: A.H.host } })
    expect(on.json().accountHomeUrl).toBe(`${new URL(issuer.url).origin}/accounts/continue`)
    expect(accountHomeUrl({ PLATFORM_OIDC_ISSUER: 'https://app.example.test/oidc' })).toBeNull()
    expect(accountHomeUrl({ PLATFORM_OIDC_ISSUER: 'https://app.example.test/oidc', PLATFORM_OIDC_SUBJECT_NAMESPACE: 'wacct_' })).toBe('https://app.example.test/accounts/continue')
    expect(accountHomeUrl({ PLATFORM_OIDC_ISSUER: 'javascript:alert(1)', PLATFORM_OIDC_SUBJECT_NAMESPACE: 'wacct_' })).toBeNull()
    expect(accountHomeUrl({ PLATFORM_OIDC_SUBJECT_NAMESPACE: 'wacct_' })).toBeNull()
  })
})

describe('the public logo URL', () => {
  it('serves the workspace\'s own logo without credentials', async () => {
    const res = await app.inject({ method: 'GET', url: '/branding/logo', headers: { host: A.H.host } })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('image/png')
    expect(Buffer.compare(res.rawPayload, PNG)).toBe(0)
    expect(res.headers['set-cookie']).toBeUndefined()
  })

  it('returns 404 on another workspace\'s host without a logo', async () => {
    const res = await app.inject({ method: 'GET', url: '/branding/logo', headers: { host: B.H.host } })
    expect(res.statusCode).toBe(404)
    expect(res.rawPayload.length).toBe(0)
  })

  it('keeps the switcher list and workspace closed without credentials', async () => {
    for (const url of ['/account/workspaces', '/auth/me', '/spaces', '/admin/branding/logo']) {
      const res = await app.inject({ method: 'GET', url, headers: { host: A.H.host } })
      expect(res.statusCode, url).not.toBe(200)
    }
  })
})
