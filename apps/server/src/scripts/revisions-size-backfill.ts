// One-time backfill of revisions.size_bytes for rows written before the column existed, so the storage
// quota counts them. Safe to re-run, also concurrently (`size_bytes IS NULL` guard). Inline rows are
// sized in SQL; offloaded rows need one `headObject` call each.
import postgres from 'postgres'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import { LogicalStorageDriver } from '../storage/index.js'
import type { StorageDriver } from '../storage/index.js'
import { requireAdminUrl } from '../db/admin-url.js'
import { resolveTenantPlan, TENANT_PLAN_COLUMNS, type TenantPlanRow } from '../plan.js'
import { bootErrorTracking } from '@wikistead/hooks'

export async function backfillRevisionSizeBytes(
  sql: postgres.Sql,
  storage: StorageDriver,
  opts: { batchSize?: number } = {},
): Promise<{ migrated: number; remaining: number }> {
  const batch = opts.batchSize ?? 100

  // Inline rows: one statement, no storage I/O.
  const inlineRes = await sql`
    UPDATE revisions SET size_bytes = octet_length(ydoc)
    WHERE size_bytes IS NULL AND ydoc IS NOT NULL
  `
  let migrated = inlineRes.count

  // Offloaded rows: one headObject round trip each, batched like backfillRevisionYdoc.
  const rows = await sql<{ id: string; ydoc_key: string }[]>`
    SELECT id, ydoc_key FROM revisions
    WHERE size_bytes IS NULL AND ydoc_key IS NOT NULL
    LIMIT ${batch}
  `
  for (const r of rows) {
    const { sizeBytes } = await storage.headObject(r.ydoc_key)
    const res = await sql`UPDATE revisions SET size_bytes = ${sizeBytes} WHERE id = ${r.id} AND size_bytes IS NULL`
    if (res.count > 0) migrated++
  }

  const [rem] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM revisions WHERE size_bytes IS NULL
  `
  return { migrated, remaining: rem.n }
}

// Runs the backfill in each namespace tenant's own schema via acquireTenantDb, as
// `backfillRevisionYdocAllTenants` does.
export async function backfillRevisionSizeBytesAllTenants(
  adminSql: postgres.Sql,
  storage: StorageDriver,
  opts: { batchSize?: number } = {},
): Promise<{ migrated: number; remaining: number; namespaceTenants: number }> {
  let migrated = 0
  let last: { migrated: number; remaining: number } = { migrated: 0, remaining: 0 }
  do {
    last = await backfillRevisionSizeBytes(adminSql, storage, opts)
    migrated += last.migrated
  } while (last.migrated > 0)
  let remaining = last.remaining

  const nsTenants = await pool<({ id: string; slug: string; isolation: string } & TenantPlanRow)[]>`
    SELECT id, slug, isolation, ${pool(TENANT_PLAN_COLUMNS)} FROM tenants WHERE isolation = 'namespace'`
  for (const row of nsTenants) {
    const tenant = { id: row.id, slug: row.slug, isolation: row.isolation, plan: resolveTenantPlan(row).plan } as unknown as Tenant
    const db = await acquireTenantDb(tenant)
    try {
      do {
        last = await backfillRevisionSizeBytes(db.sql, storage, opts)
        migrated += last.migrated
      } while (last.migrated > 0)
      remaining += last.remaining
    } finally {
      await db.release()
    }
  }
  return { migrated, remaining, namespaceTenants: nsTenants.length }
}

// CLI entry: run only when invoked directly (not when imported by a test).
if (import.meta.url === `file://${process.argv[1]}`) {
  await bootErrorTracking('job:revisions-size-backfill')
  const adminPool = postgres(requireAdminUrl('revisions-size-backfill'))
  const storage = new LogicalStorageDriver()
  try {
    const { migrated, remaining, namespaceTenants } = await backfillRevisionSizeBytesAllTenants(adminPool, storage)
    console.log(`revisions:size-backfill — migrated ${migrated} revision(s) across public + ${namespaceTenants} namespace tenant(s); ${remaining} remaining`)
  } finally {
    await adminPool.end()
    await pool.end()
  }
}
