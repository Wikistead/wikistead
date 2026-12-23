import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import type { Tenant } from '@wikistead/types'
import { registerSamlEntitlement, resetSamlEntitlement } from '../auth/saml-entitlement.js'
import { resolveEntitlements } from '@wikistead/entitlements'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
// A private tenant: the tests write a `tenant_saml` row and delete the login-prefs row.
const SLUG = 'tadminlogin'
const HOST = `${SLUG}.localhost`
let app: FastifyInstance
let pt: PrivateTenant
let tenant: Tenant
let memberSid: string

const ADMIN_H = { host: HOST, authorization: 'Bearer dev-token' }

beforeAll(async () => {
  // One test uses SAML as the tenant's own IdP, so SAML is entitled here (it is off by default).
  registerSamlEntitlement((t) => resolveEntitlements(t.plan).samlSso)
  app = await buildApp()
  await app.ready()
  pt = await privateTenant(admin, SLUG)
  tenant = (await new TenantRegistry(pool).findBySlug(SLUG))! as Tenant
  // `privateTenant` enables password sign-in, which counts as the tenant's own way in. Start without it.
  await admin`DELETE FROM tenant_login_prefs WHERE tenant_id = ${tenant.id}`
  const valkey = new IORedis(TEST_VALKEY_URL)
  memberSid = await createSession(valkey, { tenantId: tenant.id, sub: 'lmadmin-member', role: 'member' })
  valkey.disconnect()
  // A tenant member, so the 403 below comes from the admin check.
  await writeTuples(fgaClient, [{ user: 'user:lmadmin-member', relation: 'member', object: `tenant:${tenant.id}` }])
}, 30_000)

afterEach(async () => {
  await admin`DELETE FROM tenant_login_prefs WHERE tenant_id = ${tenant.id}`.catch(() => {})
  await admin`DELETE FROM tenant_saml WHERE tenant_id = ${tenant.id}`.catch(() => {})
  await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${tenant.id}`.catch(() => {})
  delete process.env.PLATFORM_OIDC_ISSUER
  delete process.env.PLATFORM_OIDC_CLIENT_ID
  delete process.env.PLATFORM_OIDC_REDIRECT_URI
  delete process.env.LOGIN_METHODS
})
afterAll(async () => {
  resetSamlEntitlement()
  await deleteTuples(fgaClient, [{ user: 'user:lmadmin-member', relation: 'member', object: `tenant:${tenant.id}` }]).catch(() => {})
  await app.close()
  await pt.dispose()
  await admin.end()
  await pool.end()
}, 30_000)

const setPlatformEnv = () => {
  process.env.PLATFORM_OIDC_ISSUER = 'https://platform.example'
  process.env.PLATFORM_OIDC_CLIENT_ID = 'pc'
  process.env.PLATFORM_OIDC_REDIRECT_URI = `http://${HOST}/auth/callback`
}
const enableTenantOidc = async () => {
  // no tenant uniqueness on tenant_oidc, so idempotence by hand
  const [row] = await admin<{ id: string }[]>`SELECT id FROM tenant_oidc WHERE tenant_id = ${tenant.id} ORDER BY sort, id LIMIT 1`
  if (row) await admin`UPDATE tenant_oidc SET enabled = true WHERE id = ${row.id}`
  else await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, redirect_uri, enabled)
    VALUES (${crypto.randomUUID()}, ${tenant.id}, 'https://idp.example', 'c', ${'http://' + HOST + '/auth/callback'}, true)`
}
const get = (h: Record<string, string> = ADMIN_H) => app.inject({ method: 'GET', url: '/admin/login-methods', headers: h })
const patch = (enabled: boolean, h: Record<string, string> = ADMIN_H) =>
  app.inject({ method: 'PATCH', url: '/admin/login-methods', headers: h, payload: { platformLoginEnabled: enabled } })

describe('/admin/login-methods', () => {
  it('returns 403 to a non-admin member on GET and PATCH', async () => {
    const H = { host: HOST, cookie: `${SESSION_COOKIE}=${memberSid}` }
    expect((await get(H)).statusCode).toBe(403)
    expect((await patch(false, H)).statusCode).toBe(403)
  })

  it('platform login can be turned off only with an effective own IdP', async () => {
    setPlatformEnv()
    const denied = await patch(false)
    expect(denied.statusCode).toBe(409)
    expect(denied.json()).toMatchObject({ code: 'own_idp_required' })
    expect((await get()).json().methods['platform-oidc'].selected, 'nothing persisted').toBe(true)

    await enableTenantOidc() // an effective own IdP, an enabled row the resolver loads
    expect((await patch(false)).statusCode).toBe(204)
    const view = (await get()).json()
    expect(view.methods['platform-oidc'].selected).toBe(false)
    expect(view.methods['platform-oidc'].effective).toBe(false)
    expect(view.methods['tenant-oidc'].effective).toBe(true)
    // Turning it back on needs no precondition.
    expect((await patch(true)).statusCode).toBe(204)
    expect((await get()).json().methods['platform-oidc'].effective).toBe(true)
  })

  it('hides platform login from the options and the start URL when turned off', async () => {
    setPlatformEnv()
    // SAML as the own IdP: with tenant OIDC, /auth/login would serve that IdP instead.
    await admin`INSERT INTO tenant_saml (id, tenant_id, idp_entity_id, sso_url, idp_cert_enc, sp_entity_id, acs_url, enabled)
      VALUES (${crypto.randomUUID()}, ${tenant.id}, 'https://idp.example/meta', 'https://idp.example/sso', 'enc', 'https://wks/sp', 'https://wks/acs', true)`
    try {
      await enableTenantOidc()
      expect((await patch(false)).statusCode).toBe(204)
      await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${tenant.id}` // saml remains the own IdP
      const options = await app.inject({ method: 'GET', url: '/auth/login-options', headers: { host: HOST } })
      expect(options.json().methods, 'only the own IdP is offered').toEqual(['saml'])
      const login = await app.inject({ method: 'GET', url: '/auth/login', headers: { host: HOST } })
      expect(login.statusCode, 'the OIDC start must refuse too').toBe(404)
      expect(login.json()).toMatchObject({ error: 'not found' })
    } finally {
      await admin`DELETE FROM tenant_saml WHERE tenant_id = ${tenant.id}`.catch(() => {})
    }
  })

  it('re-enables platform login when the last own IdP is removed', async () => {
    setPlatformEnv()
    await enableTenantOidc()
    expect((await patch(false)).statusCode).toBe(204)
    await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${tenant.id}`
    const options = await app.inject({ method: 'GET', url: '/auth/login-options', headers: { host: HOST } })
    expect(options.json().methods, 'platform is back, never an empty set').toEqual(['oidc'])
    const login = await app.inject({ method: 'GET', url: '/auth/login', headers: { host: HOST } })
    expect(login.statusCode, 'the start URL works again').toBe(302)
    const view = (await get()).json()
    expect(view.methods['platform-oidc'].selected, 'the stored intent is untouched').toBe(false)
    expect(view.methods['platform-oidc'].effective, 'the panel shows the lapse').toBe(true)
  })

  it('reports a method excluded by policy as unavailable and keeps the selection', async () => {
    await enableTenantOidc()
    process.env.LOGIN_METHODS = 'platform-oidc,saml'
    const view = (await get()).json()
    expect(view.methods['tenant-oidc']).toMatchObject({ inCeiling: false, selected: true, effective: false })
  })

  it('/auth/login-options publishes the method kinds', async () => {
    await enableTenantOidc()
    const options = await app.inject({ method: 'GET', url: '/auth/login-options', headers: { host: HOST } })
    expect(options.json().methods).toEqual(['oidc'])
  })

  it('PLATFORM_OIDC_LABEL appears in both login-method responses and is null when unset', async () => {
    setPlatformEnv()
    try {
      expect((await get()).json().methods['platform-oidc'].label, 'unset → null').toBeNull()
      const before = await app.inject({ method: 'GET', url: '/auth/login-options', headers: { host: HOST } })
      expect(before.json().connections.find((c: { kind: string }) => c.kind === 'platform').label, 'unset → null').toBeNull()

      process.env.PLATFORM_OIDC_LABEL = 'Wikistead'
      expect((await get()).json().methods['platform-oidc'].label).toBe('Wikistead')
      const after = await app.inject({ method: 'GET', url: '/auth/login-options', headers: { host: HOST } })
      expect(after.json().connections.find((c: { kind: string }) => c.kind === 'platform').label).toBe('Wikistead')
    } finally {
      delete process.env.PLATFORM_OIDC_LABEL
    }
  })
})
