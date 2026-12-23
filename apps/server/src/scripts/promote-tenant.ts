// Promotes a tenant from logical to namespace isolation: `pnpm tenant:promote <slug|id>`.
//
// Idempotent and non-destructive (public rows are kept for rollback). Only database rows move. Storage
// and search stay keyed by tenant id. There is no live cutover yet, so run it in a maintenance window.
import postgres from 'postgres'
import type { Tenant, TenantIsolation } from '@wikistead/types'
import { promoteTenantToNamespace } from '../db/namespace.js'
import { requireAdminUrl } from '../db/admin-url.js'
import { bootErrorTracking } from '@wikistead/hooks'

// Looks up a tenant by slug or id.
async function loadTenantForPromotion(sql: postgres.Sql, key: string): Promise<Tenant | null> {
  const rows = await sql<{ id: string; slug: string; custom_domain: string | null; isolation: string; plan: string; seat_quantity: number | null }[]>`
    SELECT id, slug, custom_domain, isolation, plan, seat_quantity FROM tenants WHERE slug = ${key} OR id = ${key} LIMIT 1`
  const r = rows[0]
  if (!r) return null
  return {
    id: r.id,
    slug: r.slug,
    customDomain: r.custom_domain ?? undefined,
    isolation: r.isolation as TenantIsolation,
    plan: r.plan,
    seatQuantity: r.seat_quantity,
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await bootErrorTracking('job:promote-tenant')
  const key = process.argv[2]
  if (!key) { console.error('usage: pnpm tenant:promote <slug|id>'); process.exit(1) }
  // Migrations do not reach `ns_*` schemas, so a promoted tenant stops receiving them. Promotion is refused
  // unless WIKISTEAD_ALLOW_PROMOTION=1, where the operator maintains that schema by hand.
  // Checked before the tenant lookup, so the refusal does not reveal which tenants exist.
  if (process.env.WIKISTEAD_ALLOW_PROMOTION !== '1') {
    console.error('refused: promotion is closed — migrations do not reach ns_* schemas,')
    console.error('so this tenant would stop receiving schema changes the moment it is promoted.')
    console.error('Set WIKISTEAD_ALLOW_PROMOTION=1 to override, and own the drift by hand.')
    process.exit(1)
  }
  const admin = postgres(requireAdminUrl('promote-tenant'))
  try {
    const tenant = await loadTenantForPromotion(admin, key)
    if (!tenant) { console.error(`tenant not found: ${key}`); process.exit(1) }
    if (tenant.isolation === 'namespace') { console.log(`tenant ${tenant.slug} (${tenant.id}) is already namespace-isolated`); process.exit(0) }
    console.log(`promoting tenant ${tenant.slug} (${tenant.id}) → namespace …`)
    await promoteTenantToNamespace(tenant, admin)
    console.log(`done. rows copied into a dedicated schema (public rows kept for rollback); isolation flipped to namespace.`)
  } finally {
    await admin.end()
  }
}
