// Only the platform connection on a deployment that declares the account namespace tells the issuer
// the invite token (`wks_invite`), so the invitee can sign up there and return to the invitation.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const ENV_KEYS = ['PLATFORM_OIDC_ISSUER', 'PLATFORM_OIDC_CLIENT_ID', 'PLATFORM_OIDC_REDIRECT_URI', 'PLATFORM_OIDC_SUBJECT_NAMESPACE', 'LOGIN_METHODS'] as const
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}
const TOKEN = `inv_${'x'.repeat(43)}`

let app: FastifyInstance
let platform: TestIssuer
let tenantIdp: TestIssuer
let pt: PrivateTenant
let connId = ''

const start = async (connection: string, invite: string | null) => {
  const res = await app.inject({
    method: 'GET',
    url: `/auth/login?connection=${encodeURIComponent(connection)}${invite ? `&invite=${encodeURIComponent(invite)}` : ''}&returnTo=%2F`,
    headers: { host: pt.H.host },
  })
  expect(res.statusCode, res.body).toBe(302)
  return new URL(res.headers.location as string)
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  delete process.env.LOGIN_METHODS
  platform = await startTestIssuer({ clientId: 'wikistead-workspaces' })
  tenantIdp = await startTestIssuer({ clientId: 'tenant-idp' })
  pt = await privateTenant(admin, 'tinv')
  process.env.PLATFORM_OIDC_ISSUER = platform.url
  process.env.PLATFORM_OIDC_CLIENT_ID = 'wikistead-workspaces'
  process.env.PLATFORM_OIDC_REDIRECT_URI = `http://${pt.H.host}/auth/callback`
  connId = randomUUID()
  await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${pt.id}`
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, trust_groups, label)
    VALUES (${connId}, ${pt.id}, ${tenantIdp.url}, 'tenant-idp', NULL, 'openid email profile', ${`http://${pt.H.host}/auth/callback`}, true, 0, false, 'Company SSO')`
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${pt.id}`.catch(() => {})
  await pt.dispose()
  await app.close()
  await platform.close()
  await tenantIdp.close()
  await admin.end()
  await pool.end()
}, 60_000)

describe('only the account issuer is told the invite', () => {
  it('the platform connection with an account namespace carries wks_invite', async () => {
    process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE = 'wacct_'
    const u = await start('platform', TOKEN)
    expect(u.origin).toBe(new URL(platform.url).origin)
    expect(u.searchParams.get('wks_invite')).toBe(TOKEN)
    // The hint is added first, so it cannot replace the security parameters.
    expect(u.searchParams.get('state')).toBeTruthy()
    expect(u.searchParams.get('code_challenge_method')).toBe('S256')
  })

  it('the same connection without the declaration (a self-hosted platform IdP) is not told', async () => {
    delete process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE
    const u = await start('platform', TOKEN)
    expect(u.origin).toBe(new URL(platform.url).origin)
    expect(u.searchParams.has('wks_invite')).toBe(false)
  })

  it('a tenant\'s own OIDC connection is never told, even where the namespace is declared', async () => {
    process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE = 'wacct_'
    const u = await start(connId, TOKEN)
    expect(u.origin).toBe(new URL(tenantIdp.url).origin)
    expect(u.searchParams.has('wks_invite')).toBe(false)
    expect(u.search).not.toContain(TOKEN)
  })

  it('a sign-in that is not from an invitation carries nothing', async () => {
    process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE = 'wacct_'
    const u = await start('platform', null)
    expect(u.searchParams.has('wks_invite')).toBe(false)
  })
})
