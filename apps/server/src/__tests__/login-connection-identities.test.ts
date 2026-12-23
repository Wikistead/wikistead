import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { updateTenantOidc, type DiscoveryFetch } from '../routes/tenant-oidc.js'
import { resolveLoginConnections } from '../auth/login-methods.js'
import { provisionTenant } from '../auth/provisioning.js'
import { registerSamlEntitlement, resetSamlEntitlement } from '../auth/saml-entitlement.js'
import { resolveEntitlements } from '@wikistead/entitlements'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const asTenant = (id: string, plan = 'business'): Tenant => ({ id, slug: id, plan, isolation: 'logical' }) as Tenant
const fakeDiscovery: DiscoveryFetch = async () => ({
  authorization_endpoint: 'https://idp.example/authorize',
  token_endpoint: 'https://idp.example/token',
  jwks_uri: 'https://idp.example/jwks',
})

let tenantId = ''
let db: TenantDb
let adminSub = ''

beforeAll(async () => {
  // samlEntitled defaults to false, so register a predicate here. It reads through the
  // entitlements resolver, so the override below still applies.
  registerSamlEntitlement((t) => resolveEntitlements(t.plan).samlSso)
  adminSub = `lcconn-admin-${STAMP}`
  const t = await provisionTenant(fgaClient, { slug: `lcconn-${STAMP}`, admin: { sub: adminSub } })
  tenantId = t.tenantId
  db = await acquireTenantDb(asTenant(tenantId))
}, 60_000)

afterAll(async () => {
  resetSamlEntitlement()
  await db.release()
  await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
  await admin.end()
  await pool.end()
}, 60_000)

const save = (enabled: boolean) =>
  updateTenantOidc(db, fgaClient, {
    tenantId, userId: adminSub, issuer: 'https://idp.example', clientId: 'c1',
    redirectUri: 'https://app.example/auth/callback', enabled, plan: 'business',
  }, fakeDiscovery)

describe('connection identities and the list resolver', () => {
  it('legacy admin surface mints a uuid (not the tenant id) and stays single-row', async () => {
    await save(true)
    const rows1 = await admin<{ id: string }[]>`SELECT id FROM tenant_oidc WHERE tenant_id = ${tenantId}`
    expect(rows1.length).toBe(1)
    expect(rows1[0]!.id).not.toBe(tenantId)
    expect(rows1[0]!.id).toMatch(/^[0-9a-f-]{36}$/)

    await save(true) // a second save updates the row
    const rows2 = await admin<{ id: string }[]>`SELECT id FROM tenant_oidc WHERE tenant_id = ${tenantId}`
    expect(rows2.length, 'still one row').toBe(1)
    expect(rows2[0]!.id, 'the same connection, updated in place').toBe(rows1[0]!.id)
  }, 60_000)

  it('resolveLoginConnections returns an ordered list of enabled connections within the ceiling', async () => {
    // Insert a second connection directly (the legacy surface manages one row). Its id sorts before the first,
    // so only `sort` can produce the expected order.
    const [firstRow] = await admin<{ id: string }[]>`SELECT id FROM tenant_oidc WHERE tenant_id = ${tenantId} ORDER BY sort, id LIMIT 1`
    const secondId = firstRow!.id > '0' ? '0' + randomUUID().slice(1) : randomUUID()
    await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, redirect_uri, enabled, sort)
      VALUES (${secondId}, ${tenantId}, 'https://idp2.example', 'c2', 'https://app.example/auth/callback', true, 1)`
    try {
      const list = await resolveLoginConnections(db, { plan: 'business' }, 'tenant-oidc')
      expect(list.map((c) => c.kind)).toEqual(['oidc', 'oidc'])
      expect(list[1]!.id).toBe(secondId)
      expect(list[0]!.id, 'the legacy surface row sorts first (sort 0)').not.toBe(secondId)

      // disabled rows drop out
      await admin`UPDATE tenant_oidc SET enabled = false WHERE id = ${secondId}`
      const afterDisable = await resolveLoginConnections(db, { plan: 'business' }, 'tenant-oidc')
      expect(afterDisable.map((c) => c.id)).not.toContain(secondId)

      // the ceiling excludes the whole kind
      const ceilingOut = await resolveLoginConnections(db, { plan: 'business' }, 'saml')
      expect(ceilingOut.filter((c) => c.kind === 'oidc')).toEqual([])
    } finally {
      await admin`DELETE FROM tenant_oidc WHERE id = ${secondId}`
    }
  }, 60_000)

  it('lists SAML only when entitled, with its own minted id', async () => {
    const samlId = randomUUID()
    // The table holds one row per tenant, so clear any leftover from an interrupted run.
    await admin`DELETE FROM tenant_saml WHERE tenant_id = ${tenantId}`
    await admin`INSERT INTO tenant_saml (id, tenant_id, idp_entity_id, sso_url, idp_cert_enc, sp_entity_id, acs_url, enabled)
      VALUES (${samlId}, ${tenantId}, 'https://idp.example/meta', 'https://idp.example/sso', 'enc', 'https://wks/sp', 'https://wks/acs', true)`
    try {
      const entitled = await resolveLoginConnections(db, { plan: 'business' }, 'tenant-oidc,saml')
      const saml = entitled.find((c) => c.kind === 'saml')
      expect(saml?.id).toBe(samlId)
      // The default resolver is UNLIMITED, so the entitlement gate needs a per-plan resolver
      const { registerEntitlementsResolver, resetEntitlementsResolver, resolveEntitlements } = await import('@wikistead/entitlements')
      const unlimited = resolveEntitlements('business')
      registerEntitlementsResolver((plan) => ({ ...unlimited, samlSso: plan !== 'free' }))
      try {
        const unentitled = await resolveLoginConnections(db, { plan: 'free' }, 'tenant-oidc,saml')
        expect(unentitled.find((c) => c.kind === 'saml'), 'entitlement gate').toBeUndefined()
      } finally {
        resetEntitlementsResolver()
      }
    } finally {
      await admin`DELETE FROM tenant_saml WHERE id = ${samlId}`
    }
  }, 60_000)

  it('appends the platform connection last, and the platform-off pref needs an effective own IdP', async () => {
    process.env.PLATFORM_OIDC_ISSUER = 'https://platform.example'
    process.env.PLATFORM_OIDC_CLIENT_ID = 'pc'
    process.env.PLATFORM_OIDC_REDIRECT_URI = 'https://app.example/auth/callback'
    try {
      const list = await resolveLoginConnections(db, { plan: 'business' })
      expect(list[list.length - 1], 'platform last').toMatchObject({ id: 'platform', kind: 'platform' })
      expect(list.some((c) => c.kind === 'oidc'), 'own IdP present').toBe(true)
      // With PLATFORM_OIDC_LABEL unset, the connection's label stays null and the screen keeps its
      // fixed wording.
      expect(list[list.length - 1]!.label, 'unset label → null (today\'s copy)').toBeNull()

      await admin`INSERT INTO tenant_login_prefs (tenant_id, platform_login_disabled) VALUES (${tenantId}, true)
        ON CONFLICT (tenant_id) DO UPDATE SET platform_login_disabled = true`
      const enforced = await resolveLoginConnections(db, { plan: 'business' })
      expect(enforced.some((c) => c.kind === 'platform'), 'SSO enforcement drops platform while own IdP lives').toBe(false)

      // the lapse: no own IdP effective → platform returns despite the stored pref
      const lapsed = await resolveLoginConnections(db, { plan: 'business' }, 'platform-oidc')
      expect(lapsed.map((c) => c.kind), 'platform lapses back open').toEqual(['platform'])
    } finally {
      await admin`DELETE FROM tenant_login_prefs WHERE tenant_id = ${tenantId}`.catch(() => {})
      for (const k of ['PLATFORM_OIDC_ISSUER', 'PLATFORM_OIDC_CLIENT_ID', 'PLATFORM_OIDC_REDIRECT_URI']) delete process.env[k]
    }
  }, 60_000)

  // PLATFORM_OIDC_LABEL only fills the connection's `label`. No gate reads it.
  it('labels the platform connection with the trimmed PLATFORM_OIDC_LABEL and ignores blank', async () => {
    process.env.PLATFORM_OIDC_ISSUER = 'https://platform.example'
    process.env.PLATFORM_OIDC_CLIENT_ID = 'pc'
    process.env.PLATFORM_OIDC_REDIRECT_URI = 'https://app.example/auth/callback'
    process.env.PLATFORM_OIDC_LABEL = '  Wikistead  '
    try {
      const list = await resolveLoginConnections(db, { plan: 'business' })
      const platform = list.find((c) => c.kind === 'platform')
      expect(platform?.label, 'trimmed').toBe('Wikistead')

      process.env.PLATFORM_OIDC_LABEL = '   '
      const blank = await resolveLoginConnections(db, { plan: 'business' })
      expect(blank.find((c) => c.kind === 'platform')?.label, 'whitespace-only reads as unset').toBeNull()
    } finally {
      for (const k of ['PLATFORM_OIDC_ISSUER', 'PLATFORM_OIDC_CLIENT_ID', 'PLATFORM_OIDC_REDIRECT_URI', 'PLATFORM_OIDC_LABEL']) delete process.env[k]
    }
  }, 60_000)
})

// The table allows several connections per tenant, so the legacy surface keeps one row in code. Two concurrent
// first saves must not both insert.
describe('concurrent first saves mint exactly one connection', () => {
  it('two parallel saves on a fresh tenant land on one row', async () => {
    const sub2 = `lcconnb-admin-${STAMP}`
    const t2 = await provisionTenant(fgaClient, { slug: `lcconnb-${STAMP}`, admin: { sub: sub2 } })
    const db2 = await acquireTenantDb(asTenant(t2.tenantId))
    try {
      const one = () => updateTenantOidc(db2, fgaClient, {
        tenantId: t2.tenantId, userId: sub2, issuer: 'https://idp.example', clientId: 'c1',
        redirectUri: 'https://app.example/auth/callback', enabled: true, plan: 'business',
      }, fakeDiscovery)
      await Promise.all([one(), one()])
      const rows = await admin<{ id: string }[]>`SELECT id FROM tenant_oidc WHERE tenant_id = ${t2.tenantId}`
      expect(rows.length, 'the advisory lock serializes the saves into one connection').toBe(1)
    } finally {
      await db2.release()
      await admin`DELETE FROM tenants WHERE id = ${t2.tenantId}`.catch(() => {})
    }
  }, 60_000)
})
