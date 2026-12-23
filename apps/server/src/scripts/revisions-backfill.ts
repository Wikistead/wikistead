// Moves legacy inline revision ydocs to object storage: `pnpm revisions:backfill`. Run in batches until
// `remaining` is 0. Safe to re-run.
//
// Writes the object first, then points the row at it and clears the inline bytes, so a crash leaves at
// most an orphan blob for GC. The `ydoc_key IS NULL` guard makes concurrent runs safe.
import postgres from 'postgres'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import { LogicalStorageDriver } from '../storage/index.js'
import type { StorageDriver } from '../storage/index.js'
import { storeRevisionYdoc } from '../routes/revision-ydoc.js'
import { requireAdminUrl } from '../db/admin-url.js'
import { resolveTenantPlan, TENANT_PLAN_COLUMNS, type TenantPlanRow } from '../plan.js'
import { bootErrorTracking } from '@wikistead/hooks'

export async function backfillRevisionYdoc(
  sql: postgres.Sql,
  storage: StorageDriver,
  opts: { batchSize?: number } = {},
): Promise<{ migrated: number; remaining: number }> {
  const batch = opts.batchSize ?? 100
  const rows = await sql<{ id: string; tenant_id: string; ydoc: Buffer }[]>`
    SELECT id, tenant_id, ydoc FROM revisions
    WHERE ydoc_key IS NULL AND ydoc IS NOT NULL
    LIMIT ${batch}
  `
  let migrated = 0
  for (const r of rows) {
    const key = await storeRevisionYdoc(storage, r.tenant_id, new Uint8Array(r.ydoc)) // S3 first
    // Point at the key and drop the inline bytes. The guard avoids racing a concurrent backfill.
    const res = await sql`UPDATE revisions SET ydoc_key = ${key}, ydoc = NULL WHERE id = ${r.id} AND ydoc_key IS NULL`
    if (res.count > 0) migrated++
  }
  const [rem] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM revisions WHERE ydoc_key IS NULL AND ydoc IS NOT NULL
  `
  return { migrated, remaining: rem.n }
}

// Runs `backfillRevisionYdoc` in each namespace tenant's own schema via `acquireTenantDb`, since the
// admin connection only sees `public`. A missed tenant is simply migrated on the next run, so a short
// registry read does not refuse. The registry is read on the app-role `pool`.
export async function backfillRevisionYdocAllTenants(
  adminSql: postgres.Sql,
  storage: StorageDriver,
  opts: { batchSize?: number } = {},
): Promise<{ migrated: number; remaining: number; namespaceTenants: number }> {
  let migrated = 0
  let last: { migrated: number; remaining: number } = { migrated: 0, remaining: 0 }
  do {
    last = await backfillRevisionYdoc(adminSql, storage, opts)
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
        last = await backfillRevisionYdoc(db.sql, storage, opts)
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
  await bootErrorTracking('job:revisions-backfill')
  const adminPool = postgres(requireAdminUrl('revisions-backfill'))
  const storage = new LogicalStorageDriver()
  try {
    const { migrated, remaining, namespaceTenants } = await backfillRevisionYdocAllTenants(adminPool, storage)
    console.log(`revisions:backfill — migrated ${migrated} inline revision(s) across public + ${namespaceTenants} namespace tenant(s); ${remaining} remaining`)
  } finally {
    await adminPool.end()
    // End the app-role pool too, or connections stay open until idle_timeout.
    await pool.end()
  }
}
