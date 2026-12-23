// Storage GC: reclaims orphaned and soft-deleted attachments. `pnpm storage:gc`.
//
//   pending > 1h  the client never finished the upload. The row is deleted (it was never confirmed).
//   deleted       legacy soft-deleted rows. The row is deleted and the object queued on the purge
//                 outbox in one transaction. This script never deletes objects itself.
//
// Each tenant is scanned in its own operative schema. A namespace tenant's frozen `public` copy can
// still show a confirmed upload as pending, and `s3_key` is unique only per schema, so scanning only
// `public` could delete a live attachment's object. Logical tenants share one `public` query that
// excludes those frozen copies, and namespace tenants are scanned one at a time.
import postgres from 'postgres'
import type { Tenant } from '@wikistead/types'
import { pool, assertBypassesRls } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import { LogicalStorageDriver } from '../storage/index.js'
import type { StorageDriver } from '../storage/index.js'
import { enqueueStoragePurge } from '../storage/purge-outbox.js'
import { requireAdminUrl } from '../db/admin-url.js'
import { exitUnlessPrimary } from '../site-gate.js'
import { resolveTenantPlan, TENANT_PLAN_COLUMNS, type TenantPlanRow } from '../plan.js'
import { bootErrorTracking, captureError } from '@wikistead/hooks'

async function gcStalePending(
  sql: postgres.Sql,
  storage: StorageDriver,
  extraFilter: postgres.PendingQuery<postgres.Row[]>,
): Promise<void> {
  const stale = await sql<{ id: string; s3_key: string }[]>`
    SELECT id, s3_key FROM attachments
    WHERE status = 'pending' AND created_at < now() - INTERVAL '1 hour' ${extraFilter}
  `
  for (const { id, s3_key } of stale) {
    try { await storage.deleteObject(s3_key) } catch {}
    await sql`DELETE FROM attachments WHERE id = ${id}`
    console.log(`gc: removed stale pending ${id}`)
  }
}

// `runTx` is `sql.begin` on the admin pool for logical tenants, or `TenantDb.tx` for a namespace tenant.
// The row delete and the purge record commit together.
async function gcDeleted(
  sql: postgres.Sql,
  runTx: <T>(fn: (tx: postgres.Sql) => Promise<T>) => Promise<T>,
  extraFilter: postgres.PendingQuery<postgres.Row[]>,
): Promise<void> {
  const deleted = await sql<{ id: string; tenant_id: string; s3_key: string }[]>`
    SELECT id, tenant_id, s3_key FROM attachments WHERE status = 'deleted' ${extraFilter}
  `
  for (const { id, tenant_id, s3_key } of deleted) {
    try {
      await runTx(async (tx) => {
        const [gone] = await tx<{ id: string }[]>`DELETE FROM attachments WHERE id = ${id} AND status = 'deleted' RETURNING id`
        if (gone) await enqueueStoragePurge(tx, { tenantId: tenant_id, kind: 'attachment', s3Key: s3_key })
      })
      console.log(`gc: queued the purge of deleted ${id}`)
    } catch (err) {
      captureError(err, { worker: 'storage-gc', level: 'warning' }) // retried next run
      console.error(`gc: failed to clean ${id}, will retry next run`)
    }
  }
}

export async function runStorageGc(storage: StorageDriver): Promise<void> {
  const adminPool = postgres(requireAdminUrl('storage-gc'))
  try {
    // A connection subject to RLS would read zero rows from every query below.
    await assertBypassesRls(adminPool)
    // The tenant registry is always read on the app-role `pool`.
    const tenants = await pool<({ id: string; slug: string; isolation: string } & TenantPlanRow)[]>`
      SELECT id, slug, isolation, ${pool(TENANT_PLAN_COLUMNS)} FROM tenants`
    // Refuse on a partial registry read so that no tenant is silently skipped.
    if (tenants.length === 0) {
      throw new Error('storage:gc refused: the tenant registry answered zero tenants — a broken read, not an empty deployment')
    }
    const namespaceTenantIds = tenants.filter((t) => t.isolation === 'namespace').map((t) => t.id)

    // Logical tenants: one `public` scan, excluding namespace tenants' frozen copies.
    const excludeNs = namespaceTenantIds.length > 0
      ? adminPool`AND tenant_id NOT IN ${adminPool(namespaceTenantIds)}`
      : adminPool``
    await gcStalePending(adminPool, storage, excludeNs)
    await gcDeleted(adminPool, (fn) => adminPool.begin((tx) => fn(tx as unknown as postgres.Sql)) as never, excludeNs)

    // Namespace tenants: each in its own schema.
    for (const row of tenants) {
      if (row.isolation !== 'namespace') continue
      const tenant = { id: row.id, slug: row.slug, isolation: row.isolation, plan: resolveTenantPlan(row).plan } as unknown as Tenant
      const db = await acquireTenantDb(tenant)
      try {
        await gcStalePending(db.sql, storage, db.sql``)
        await gcDeleted(db.sql, (fn) => db.tx(fn), db.sql``)
      } finally {
        await db.release()
      }
    }
  } finally {
    await adminPool.end()
  }
}

// CLI entry, which stays inert when a test imports the module.
if (import.meta.url === `file://${process.argv[1]}`) {
  await bootErrorTracking('job:storage-gc')
  await exitUnlessPrimary('storage-gc')
  const storage = new LogicalStorageDriver()
  try {
    await runStorageGc(storage)
    console.log('gc complete')
  } finally {
    // End the app-role pool here. runStorageGc cannot, because tests call it repeatedly with a shared pool.
    await pool.end()
  }
}
