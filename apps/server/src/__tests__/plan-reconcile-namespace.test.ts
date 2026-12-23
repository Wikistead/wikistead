// A promoted tenant's members and custom_domains live in `ns_<tenant>` (the `public` copy is frozen).
// Uses a private tenant since the batch commits globally.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { reconcilePlans } from '../scripts/plan-reconcile.js'
import { UNLIMITED, registerEntitlementsResolver, resetEntitlementsResolver } from '@wikistead/entitlements'
import { namespaceSchema, promoteTenantToNamespace } from '../db/namespace.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const tag = Date.now().toString(36)
const tenantId = `nstest_reconcile_${tag}`
const schema = namespaceSchema(tenantId)
const nsTenant = { id: tenantId, slug: tenantId, plan: 'business', isolation: 'logical' as const, seatQuantity: null }
const SUBS = ['ns-old', 'ns-mid', 'ns-new'] // inserted oldest→newest, by created_at

beforeAll(async () => {
  await admin`INSERT INTO tenants (id, slug, plan) VALUES (${tenantId}, ${tenantId}, 'business') ON CONFLICT (id) DO NOTHING`
  for (let i = 0; i < SUBS.length; i++) {
    await admin`INSERT INTO members (tenant_id, sub, role, created_at, email)
                VALUES (${tenantId}, ${SUBS[i]}, 'member', now() + make_interval(secs => ${i}), ${`${SUBS[i]}@${tenantId}.test`})
                ON CONFLICT (tenant_id, sub) DO UPDATE SET role = 'member', deactivated_at = NULL`
  }
  await admin`INSERT INTO custom_domains (tenant_id, domain, status, verification_token, verified_at)
              VALUES (${tenantId}, ${`docs.${tenantId}.test`}, 'verified', 'tok', now())`

  await promoteTenantToNamespace(nsTenant, admin) // copies members + custom_domains into ns_<tenant>, flips isolation

  // After promotion, the live rows are those in the dedicated schema.
}, 60_000)

afterEach(async () => {
  resetEntitlementsResolver()
  await admin.unsafe(`UPDATE ${schema}.members SET deactivated_at = NULL, deactivation_reason = NULL`).catch(() => {})
  await admin`UPDATE tenants SET plan = 'business', pending_plan = NULL, pending_plan_at = NULL WHERE id = ${tenantId}`.catch(() => {})
})

afterAll(async () => {
  resetEntitlementsResolver()
  await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
  await admin`DELETE FROM custom_domains WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
  await admin.end()
  await pool.end()
}, 30_000)

const downgradeTo = (plan: string) =>
  admin`UPDATE tenants SET plan = 'business', pending_plan = ${plan}, pending_plan_at = now() WHERE id = ${tenantId}`

const ownDomainRows = async () =>
  (await admin.unsafe(`SELECT domain FROM ${schema}.custom_domains WHERE tenant_id = $1`, [tenantId]) as { domain: string }[]).map((r) => r.domain)
const ownDeactivated = async () =>
  (await admin.unsafe(`SELECT sub FROM ${schema}.members WHERE tenant_id = $1 AND deactivated_at IS NOT NULL ORDER BY sub`, [tenantId]) as { sub: string }[]).map((r) => r.sub)
const publicDomainRows = async () =>
  (await admin<{ domain: string }[]>`SELECT domain FROM public.custom_domains WHERE tenant_id = ${tenantId}`).map((r) => r.domain)

describe('reconcilePlans acts on a namespace-promoted tenant\'s own rows, not the frozen public copy', () => {
  it('revokes the custom domain that lives only in ns_<tenant>.custom_domains', async () => {
    registerEntitlementsResolver(() => ({ ...UNLIMITED, customDomain: false }))
    await downgradeTo('free')

    const { domainsRevoked } = await reconcilePlans(admin, { graceSeconds: 0 })

    expect(domainsRevoked, 'the batch must report the domain it actually revoked').toEqual([`docs.${tenantId}.test`])
    expect(await ownDomainRows(), 'the live row is gone').toEqual([])
    // The frozen public copy is kept, as after promotion.
    expect(await publicDomainRows(), 'the frozen public copy is left alone').toEqual([`docs.${tenantId}.test`])
  }, 30_000)

  it('freezes over-cap seats using the members roster that lives only in ns_<tenant>.members', async () => {
    // maxSeats 1 and no admin: only the oldest (ns-old) keeps a seat.
    registerEntitlementsResolver(() => ({ ...UNLIMITED, maxSeats: 1 }))
    await downgradeTo('free')

    await reconcilePlans(admin, { graceSeconds: 0 })

    expect(await ownDeactivated(), 'the two newest are frozen in the tenant\'s own schema').toEqual(['ns-mid', 'ns-new'])
  }, 30_000)
})
