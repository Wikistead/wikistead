import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { getTenantOidc, updateTenantOidc, validateIssuer, type DiscoveryFetch } from '../routes/tenant-oidc.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const STRANGER = 'oidc-stranger'
const REDIRECT = 'http://dev.localhost/auth/callback'
const BAD_ISSUER = 'http://127.0.0.1:1/' // connection refused → discovery fails fast
let db: TenantDb
let issuer: TestIssuer

/**
 * Sets password login to a known state and returns the previous value so it can be restored.
 */
async function setLocalLogin(enabled: boolean): Promise<boolean> {
  const [row] = await admin<{ local_login_enabled: boolean }[]>`
    SELECT local_login_enabled FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`
  await admin`UPDATE tenant_login_prefs SET local_login_enabled = ${enabled} WHERE tenant_id = ${TENANT}`
  return !!row?.local_login_enabled // no row means password login is off
}
// The default fetch (safeFetchJson) is https-only and SSRF-guarded, so it rejects the local test
// issuer (checked below). Other tests inject a fake discovery fetch.
const fakeDiscovery: DiscoveryFetch = async () => ({
  authorization_endpoint: `${issuer.url}/authorize`,
  token_endpoint: `${issuer.url}/token`,
  jwks_uri: `${issuer.url}/jwks`,
})

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  issuer = await startTestIssuer({ clientId: 'wikistead-tenant' })
  // The lockout guard refuses disabling the last effective method. Tests that are not about lockout get
  // a platform IdP; the lockout tests remove it.
  process.env.PLATFORM_OIDC_ISSUER = 'https://platform.example'
  process.env.PLATFORM_OIDC_CLIENT_ID = 'pc'
  process.env.PLATFORM_OIDC_REDIRECT_URI = REDIRECT
}, 30_000)
afterAll(async () => {
  for (const k of ['PLATFORM_OIDC_ISSUER', 'PLATFORM_OIDC_CLIENT_ID', 'PLATFORM_OIDC_REDIRECT_URI']) delete process.env[k]
  await issuer.close()
  await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${TENANT}`.catch(() => {})
  await db.release()
  await admin.end()
  await pool.end()
}, 30_000)

describe('tenant OIDC settings', () => {
  it('validateIssuer accepts a valid discovery doc and rejects an unreachable issuer', async () => {
    expect(await validateIssuer(issuer.url, fakeDiscovery)).toBeNull() // endpoints present
    expect(await validateIssuer(BAD_ISSUER)).toBeTruthy()
    // a doc without endpoints is rejected even with the injected fetch
    expect(await validateIssuer(issuer.url, (async () => ({})) as DiscoveryFetch)).toBeTruthy()
  })

  it('validateIssuer with the default fetch rejects an http loopback issuer', async () => {
    // Uses the real chain (validateIssuer → safeFetchJson → resolveGuarded).
    const err = await validateIssuer(issuer.url)
    expect(err).toBeTruthy() // rejected
    expect(await validateIssuer('http://example.com/')).toBe('issuer must be an https URL')
  })

  it('a non-admin cannot update (403)', async () => {
    await expect(updateTenantOidc(db, fgaClient, {
      tenantId: TENANT, userId: STRANGER, plan: 'free', issuer: issuer.url, clientId: 'c', redirectUri: REDIRECT, enabled: false,
    })).rejects.toMatchObject({ statusCode: 403 })
  })

  it('enabling validates discovery, rejecting a bad issuer (400) and accepting a real one', async () => {
    await expect(updateTenantOidc(db, fgaClient, {
      tenantId: TENANT, userId: 'dev-user', plan: 'free', issuer: BAD_ISSUER, clientId: 'c', redirectUri: REDIRECT, enabled: true,
    })).rejects.toMatchObject({ statusCode: 400, code: 'oidc_unreachable' }) // the default fetch rejects http

    await updateTenantOidc(db, fgaClient, {
      tenantId: TENANT, userId: 'dev-user', plan: 'free', issuer: issuer.url, clientId: 'wikistead-tenant',
      clientSecret: 'top-secret', redirectUri: REDIRECT, enabled: true,
    }, fakeDiscovery)
    const v = await getTenantOidc(db)
    expect(v).toMatchObject({ issuer: issuer.url, clientId: 'wikistead-tenant', enabled: true, hasSecret: true })
    // The read never returns the secret.
    expect(JSON.stringify(v)).not.toContain('top-secret')
  })

  it('the secret is write-only, so a blank value keeps it and an explicit null clears it', async () => {
    // No secret supplied keeps the stored one. The connection is enabled, so `confirm` answers the
    // lockout guard's question (tested separately below).
    await updateTenantOidc(db, fgaClient, {
      tenantId: TENANT, userId: 'dev-user', plan: 'free', issuer: issuer.url, clientId: 'wikistead-tenant', redirectUri: REDIRECT, enabled: false, confirm: true,
    })
    expect((await getTenantOidc(db))?.hasSecret).toBe(true)
    // Explicit null clears it (public client).
    await updateTenantOidc(db, fgaClient, {
      tenantId: TENANT, userId: 'dev-user', plan: 'free', issuer: issuer.url, clientId: 'wikistead-tenant', clientSecret: null, redirectUri: REDIRECT, enabled: false,
    })
    expect((await getTenantOidc(db))?.hasSecret).toBe(false)
  })

  it('groups_claim round-trips and blank becomes null (default groups)', async () => {
    await updateTenantOidc(db, fgaClient, {
      tenantId: TENANT, userId: 'dev-user', plan: 'free', issuer: issuer.url, clientId: 'wikistead-tenant', redirectUri: REDIRECT, enabled: false, groupsClaim: 'roles',
    })
    expect((await getTenantOidc(db))?.groupsClaim).toBe('roles')
    await updateTenantOidc(db, fgaClient, {
      tenantId: TENANT, userId: 'dev-user', plan: 'free', issuer: issuer.url, clientId: 'wikistead-tenant', redirectUri: REDIRECT, enabled: false, groupsClaim: '  ',
    })
    expect((await getTenantOidc(db))?.groupsClaim).toBeNull() // blank → null, so the default 'groups' applies
  })
})

// Disabling the tenant IdP when no other method is effective would block every future login. That
// change is refused with 409 login_lockout and not saved. An already-disabled row may still be edited.
describe('tenant-oidc lockout guard', () => {
  const base = { tenantId: TENANT, userId: 'dev-user', plan: 'free', clientId: 'wikistead-tenant', redirectUri: REDIRECT }
  it('refuses a disable that empties the effective set and allows it with another method', async () => {
    await admin`DELETE FROM tenant_saml WHERE tenant_id = ${TENANT}`.catch(() => {}) // SAML off
    // Set password login explicitly: it lives on the shared fixture tenant, and leaving it on would
    // make the disable below allowed.
    const localBefore = await setLocalLogin(false)
    await updateTenantOidc(db, fgaClient, { ...base, issuer: issuer.url, enabled: true }, fakeDiscovery)
    const saved = process.env.PLATFORM_OIDC_ISSUER
    delete process.env.PLATFORM_OIDC_ISSUER // without a platform IdP the tenant IdP is the only method
    try {
      await expect(updateTenantOidc(db, fgaClient, { ...base, issuer: issuer.url, enabled: false }))
        .rejects.toMatchObject({ statusCode: 409, code: 'login_lockout' })
      expect((await getTenantOidc(db))?.enabled, 'the refused write persisted nothing').toBe(true)
    } finally {
      process.env.PLATFORM_OIDC_ISSUER = saved
    }
    // With the platform IdP back the disable is allowed, but only after a confirm, since the one
    // remaining method is federated and cannot be verified. Both steps are checked.
    await expect(updateTenantOidc(db, fgaClient, { ...base, issuer: issuer.url, enabled: false }))
      .rejects.toMatchObject({ statusCode: 409, code: 'confirm_required' })
    expect((await getTenantOidc(db))?.enabled, 'the unanswered question persisted the write anyway').toBe(true)
    await updateTenantOidc(db, fgaClient, { ...base, issuer: issuer.url, enabled: false, confirm: true })
    expect((await getTenantOidc(db))?.enabled).toBe(false)
    // An already-disabled row can be edited without the platform IdP (no transition).
    delete process.env.PLATFORM_OIDC_ISSUER
    try {
      await updateTenantOidc(db, fgaClient, { ...base, issuer: issuer.url, enabled: false, groupsClaim: 'roles' })
      expect((await getTenantOidc(db))?.groupsClaim).toBe('roles')
    } finally {
      process.env.PLATFORM_OIDC_ISSUER = saved
      await setLocalLogin(localBefore) // restore the shared tenant
    }
  })
})
