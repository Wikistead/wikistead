import type { Sql } from 'postgres'
import type { Tenant } from '@wikistead/types'
import { resolveTenantPlan, TENANT_PLAN_COLUMNS, type TenantPlanRow } from '../plan.js'

interface Row extends TenantPlanRow {
  id: string
  slug: string
  custom_domain: string | null
  isolation: 'logical' | 'namespace'
  deleted_at: Date | null
}

// The plan columns are plan.ts's TENANT_PLAN_COLUMNS (the grant columns included), so this reader cannot drop one.
const COLS = ['id', 'slug', 'custom_domain', 'isolation', 'deleted_at', ...TENANT_PLAN_COLUMNS]

interface CacheEntry { tenant: Tenant; expiresAt: number }

export class TenantRegistry {
  private readonly bySlug   = new Map<string, CacheEntry>()
  private readonly byDomain = new Map<string, CacheEntry>()
  private readonly byId     = new Map<string, CacheEntry>() // withTenantTx resolves isolation by id
  private readonly ttl = 30_000

  constructor(private readonly sql: Sql) {}

  // Id lookup for the non-request contexts (outbox drains, doc-builder, token exchange…) that
  // only hold a tenantId. Same cache/TTL semantics as the slug/domain lookups.
  async findById(id: string): Promise<Tenant | null> {
    const hit = this.fromCache(this.byId, id)
    if (hit !== undefined) return hit
    const [row] = await this.sql<Row[]>`
      SELECT ${this.sql(COLS)}
      FROM tenants WHERE id = ${id}
    `
    return this.store(row ?? null)
  }

  async findBySlug(slug: string): Promise<Tenant | null> {
    const hit = this.fromCache(this.bySlug, slug)
    if (hit !== undefined) return hit

    const [row] = await this.sql<Row[]>`
      SELECT ${this.sql(COLS)}
      FROM tenants WHERE slug = ${slug}
    `
    return this.store(row ?? null)
  }

  async findByDomain(domain: string): Promise<Tenant | null> {
    const hit = this.fromCache(this.byDomain, domain)
    if (hit !== undefined) return hit

    const [row] = await this.sql<Row[]>`
      SELECT ${this.sql(COLS)}
      FROM tenants WHERE custom_domain = ${domain}
    `
    return this.store(row ?? null)
  }

  private store(row: Row | null): Tenant | null {
    if (!row) return null
    const tenant: Tenant = {
      id: row.id,
      slug: row.slug,
      customDomain: row.custom_domain ?? undefined,
      isolation: row.isolation,
      // Effective plan: the old plan during a downgrade's grace, the new one after (even before the
      // reconcile batch commits), raised by an active plan grant. Computed here so every downstream
      // resolveEntitlements(tenant.plan) sees it. The 30s cache lag at these boundaries is harmless.
      ...(() => {
        const r = resolveTenantPlan(row)
        return { plan: r.plan, seatQuantity: r.seatQuantity, paidSeatQuantity: r.paidSeatQuantity, paidPlan: r.paidPlan, grant: r.grant }
      })(),
      // Removal grace period. Other replicas may take one cache TTL to see it, while the replica that
      // handled the request calls `forget` so it sees the change immediately.
      removalRequestedAt: row.deleted_at,
    }
    const entry: CacheEntry = { tenant, expiresAt: Date.now() + this.ttl }
    this.bySlug.set(tenant.slug, entry)
    this.byId.set(tenant.id, entry) // keep the id cache warm from any lookup path
    if (tenant.customDomain) this.byDomain.set(tenant.customDomain, entry)
    return tenant
  }

  /** Drop a tenant from every cache so the next lookup reads the row again. */
  forget(tenant: Pick<Tenant, 'id' | 'slug' | 'customDomain'>): void {
    this.byId.delete(tenant.id)
    this.bySlug.delete(tenant.slug)
    if (tenant.customDomain) this.byDomain.delete(tenant.customDomain)
  }

  private fromCache(map: Map<string, CacheEntry>, key: string): Tenant | null | undefined {
    const entry = map.get(key)
    if (!entry) return undefined
    if (Date.now() > entry.expiresAt) { map.delete(key); return undefined }
    return entry.tenant
  }
}

// Tenant enumeration for periodic workers that walk `tenants` directly (`sweepExpiredTrash`,
// `recheckCustomDomains`, `sweepShareLinkRevokeFailures`, the digest producer). They call this instead of
// a bare `SELECT id FROM tenants`, so workspaces pending removal (`deleted_at`, set by
// routes/workspace-removal.ts) are skipped in one place, and a test can check that each worker calls it.
export async function listActiveTenantIds(sql: Sql): Promise<{ id: string }[]> {
  return sql<{ id: string }[]>`SELECT id FROM tenants WHERE deleted_at IS NULL`
}

/** Every workspace, including those pending removal, which can still be restored. */
export async function listAllTenantIds(sql: Sql): Promise<{ id: string }[]> {
  return sql<{ id: string }[]>`SELECT id FROM tenants`
}
