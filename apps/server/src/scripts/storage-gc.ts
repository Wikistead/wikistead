// Storage GC: reclaims orphaned and soft-deleted attachments. `pnpm storage:gc`.
//
//   pending > 1h  the client never finished the upload.
//   deleted       legacy soft-deleted rows.
//
// Both delete the row and queue the object on the purge outbox in one transaction. This script never
// deletes objects itself.
//
// Each tenant is scanned in its own operative schema. A namespace tenant's frozen `public` copy can
// still show a confirmed upload as pending, and `s3_key` is unique only per schema, so scanning only
// `public` could delete a live attachment's object. Logical tenants share one `public` query that
// excludes those frozen copies, and namespace tenants are scanned one at a time.
import postgres from 'postgres'
import type { Tenant } from '@wikistead/types'
import { pool, assertBypassesRls } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import { enqueueStoragePurge } from '../storage/purge-outbox.js'
import { requireAdminUrl } from '../db/admin-url.js'
import { exitUnlessPrimary } from '../site-gate.js'
import { resolveTenantPlan, TENANT_PLAN_COLUMNS, type TenantPlanRow } from '../plan.js'
import { bootErrorTracking, captureError } from '@wikistead/hooks'

type RunTx = <T>(fn: (tx: postgres.Sql) => Promise<T>) => Promise<T>

// `runTx` is `sql.begin` on the admin pool for logical tenants, or `TenantDb.tx` for a namespace tenant.
// The row delete and the purge record commit together, so no object is forgotten. A failure keeps the
// row and makes the run exit non-zero.
async function collect(
  sql: postgres.Sql,
  runTx: RunTx,
  status: 'pending' | 'deleted',
  extraFilter: postgres.PendingQuery<postgres.Row[]>,
): Promise<void> {
  const due = (q: postgres.Sql) => status === 'deleted'
    ? q`status = 'deleted'`
    : q`status = 'pending' AND created_at < now() - INTERVAL '1 hour'`
  const rows = await sql<{ id: string; tenant_id: string }[]>`
    SELECT id, tenant_id FROM attachments WHERE ${due(sql)} ${extraFilter}
  `
  for (const { id, tenant_id } of rows) {
    try {
      const gone = await runTx(async (tx) => {
        const [row] = await tx<{ s3_key: string }[]>`DELETE FROM attachments WHERE id = ${id} AND ${due(tx)} RETURNING s3_key`
        if (row) await enqueueStoragePurge(tx, { tenantId: tenant_id, kind: 'attachment', s3Key: row.s3_key })
        return row !== undefined
      })
      if (gone) console.log(`gc: queued the purge of ${status} ${id}`)
    } catch (err) {
      captureError(err, { worker: 'storage-gc', level: 'warning' }) // retried next run
      console.error(`gc: failed to clean ${id}, will retry next run`)
      process.exitCode = 1
    }
  }
}

export async function runStorageGc(): Promise<void> {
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
    const adminTx: RunTx = (fn) => adminPool.begin((tx) => fn(tx as unknown as postgres.Sql)) as never
    await collect(adminPool, adminTx, 'pending', excludeNs)
    await collect(adminPool, adminTx, 'deleted', excludeNs)

    // Namespace tenants: each in its own schema.
    for (const row of tenants) {
      if (row.isolation !== 'namespace') continue
      const tenant = { id: row.id, slug: row.slug, isolation: row.isolation, plan: resolveTenantPlan(row).plan } as unknown as Tenant
      const db = await acquireTenantDb(tenant)
      try {
        await collect(db.sql, (fn) => db.tx(fn), 'pending', db.sql``)
        await collect(db.sql, (fn) => db.tx(fn), 'deleted', db.sql``)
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
  try {
    await runStorageGc()
    console.log('gc complete')
  } finally {
    // End the app-role pool here. runStorageGc cannot, because tests call it repeatedly with a shared pool.
    await pool.end()
  }
}
