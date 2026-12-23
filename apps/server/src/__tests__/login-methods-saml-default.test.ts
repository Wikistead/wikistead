// The samlSso entitlement is false until a predicate is registered, so an enabled `tenant_saml` row
// never counts as an own IdP on its own and cannot suppress platform login. The CLI case checks the
// same in a child process.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'
import { resolveAvailableLogin } from '../auth/login-methods.js'
import { samlEntitled, resetSamlEntitlement, registerSamlEntitlement } from '../auth/saml-entitlement.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
// A private tenant, because `tenant_saml` allows one row per tenant.
const SLUG = 'tsamldefault'
let pt: PrivateTenant
let tenant: Tenant
let db: TenantDb
let samlRowId: string
const PRIOR_ENV = process.env.PLATFORM_OIDC_ISSUER

beforeAll(async () => {
  pt = await privateTenant(admin, SLUG)
  tenant = { id: pt.id, slug: SLUG, plan: 'business', isolation: 'logical' } as Tenant
  db = await acquireTenantDb(tenant)
  // Clear a row left by a killed run.
  await admin`DELETE FROM tenant_saml WHERE tenant_id = ${pt.id}`
  // An enabled tenant_saml row exists...
  const [row] = await admin<{ id: string }[]>`
    INSERT INTO tenant_saml (id, tenant_id, idp_entity_id, sso_url, idp_cert_enc, sp_entity_id, acs_url, enabled)
    VALUES (gen_random_uuid()::text, ${pt.id}, 'https://idp.example', 'https://idp.example/sso', 'enc', 'https://sp.example', 'https://sp.example/acs', true)
    RETURNING id`
  samlRowId = row!.id
  // ...a platform IdP is configured...
  process.env.PLATFORM_OIDC_ISSUER = 'https://platform.example'
  process.env.PLATFORM_OIDC_CLIENT_ID = 'wikistead'
  process.env.PLATFORM_OIDC_REDIRECT_URI = 'https://dev.localhost/auth/callback'
  // ...and the tenant has turned platform login off. Password sign-in is also off, since `local`
  // would otherwise count as an own sign-in method with or without the predicate.
  await admin`
    INSERT INTO tenant_login_prefs (tenant_id, platform_login_disabled, local_login_enabled)
    VALUES (${pt.id}, TRUE, FALSE)
    ON CONFLICT (tenant_id) DO UPDATE SET platform_login_disabled = TRUE, local_login_enabled = FALSE`
}, 60_000)

afterAll(async () => {
  await admin`DELETE FROM tenant_saml WHERE id = ${samlRowId}`.catch(() => {})
  if (PRIOR_ENV === undefined) delete process.env.PLATFORM_OIDC_ISSUER
  else process.env.PLATFORM_OIDC_ISSUER = PRIOR_ENV
  await db.release()
  await pt.dispose() // takes tenant_saml, tenant_login_prefs, members and the tenant row with it
  await admin.end(); await pool.end()
}, 60_000)

describe('without a registered predicate, the SAML method never counts', () => {
  it('the predicate returns false when nothing is registered, for any plan', () => {
    resetSamlEntitlement()
    expect(samlEntitled({ plan: 'business' })).toBe(false)
    expect(samlEntitled({ plan: 'team' })).toBe(false)
  })

  it('the unimplemented SAML method is ignored and platform login stays available', async () => {
    resetSamlEntitlement()
    const available = await resolveAvailableLogin(db, tenant, async () => null)
    expect(available.methods.has('saml'), 'a method with no implementation behind it was counted').toBe(false)
    // platform_login_disabled only applies when an own IdP is effective, and here none is.
    expect(available.methods.has('platform-oidc'), 'platform login was suppressed by an unimplemented SAML method').toBe(true)
  }, 60_000)

  it('with the predicate registered, saml counts and platform login is turned off', async () => {
    // Same data, with a registered predicate.
    registerSamlEntitlement(() => true)
    try {
      const available = await resolveAvailableLogin(db, tenant, async () => null)
      expect(available.methods.has('saml'), 'the registered predicate did not reach the resolver').toBe(true)
      expect(available.methods.has('platform-oidc'),
        'an effective own IdP plus platform_login_disabled must suppress platform login').toBe(false)
    } finally {
      resetSamlEntitlement()
    }
  }, 60_000)

  it('the CLI reports the same when run as a child process', () => {
    const out = execFileSync('npx', ['tsx', 'src/scripts/login-methods.ts', SLUG], {
      cwd: resolve(import.meta.dirname, '../..'),
      encoding: 'utf8',
      env: { ...process.env },
      timeout: 120_000,
    })
    const samlLine = out.split('\n').find((l) => l.trim().startsWith('saml'))
    expect(samlLine, `no saml line in:\n${out}`).toBeDefined()
    expect(samlLine!, 'the CLI reports the entitlement blocker').toContain('blocker: entitlement')
    const platformLine = out.split('\n').find((l) => l.trim().startsWith('platform-oidc'))
    expect(platformLine!, 'and platform login stays available').toContain('EFFECTIVE')
  }, 150_000)
})
