// Reconciling GC for offloaded revision blobs: `pnpm revisions:gc`.
//
// Pruned revisions and deleted pages leave their S3 blobs behind. This diffs storage against the live
// `ydoc_key` set in two stages:
//   mark:   record an object with no live pointer (first_seen).
//   delete: on a later run, delete it if still orphaned and first_seen is past `grace`. Un-mark it if
//           it became live again or is gone.
// A blob written just before its row commits is therefore never deleted. Idempotent and cross-tenant.
import postgres from 'postgres'
import type { Tenant } from '@wikistead/types'
import { pool, assertBypassesRls } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import { LogicalStorageDriver } from '../storage/index.js'
import type { StorageDriver } from '../storage/index.js'
import { enqueueStoragePurge } from '../storage/purge-outbox.js'
import { resolveRevisionRetention } from '../revision-retention.js'
import { requireAdminUrl } from '../db/admin-url.js'
import { exitUnlessPrimary } from '../site-gate.js'
import { resolveTenantPlan, TENANT_PLAN_COLUMNS, type TenantPlanRow } from '../plan.js'
import { bootErrorTracking, captureError } from '@wikistead/hooks'

const DEFAULT_GRACE_SECONDS = 24 * 60 * 60
const REVISION_PREFIX = 'revisions/'

// The live key set is the union of `public.revisions` (every logical tenant, plus the frozen
// pre-promotion copy of namespace tenants) and each namespace tenant's own `ns_<tenant>.revisions`.
// Reading only `public` would delete live blobs of promoted tenants. The tenant registry is always read
// on the app-role `pool`.
export async function deriveLiveRevisionKeys(
  adminSql: postgres.Sql,
): Promise<{ keys: Set<string>; derived: number; total: number }> {
  // A connection subject to RLS would read zero rows here, making every blob look orphaned.
  await assertBypassesRls(adminSql)
  const tenants = await pool<({ id: string; slug: string; isolation: string } & TenantPlanRow)[]>`
    SELECT id, slug, isolation, ${pool(TENANT_PLAN_COLUMNS)} FROM tenants`
  const keys = new Set<string>()
  const publicRows = await adminSql<{ ydoc_key: string }[]>`
    SELECT ydoc_key FROM public.revisions WHERE ydoc_key IS NOT NULL`
  for (const r of publicRows) keys.add(r.ydoc_key)

  let derived = 0
  for (const row of tenants) {
    if (row.isolation !== 'namespace') { derived++; continue } // covered by the public read
    const tenant = { id: row.id, slug: row.slug, isolation: row.isolation, plan: resolveTenantPlan(row).plan } as unknown as Tenant
    const db = await acquireTenantDb(tenant)
    try {
      const rows = await db.sql<{ ydoc_key: string }[]>`SELECT ydoc_key FROM revisions WHERE ydoc_key IS NOT NULL`
      for (const r of rows) keys.add(r.ydoc_key)
      derived++
    } finally {
      await db.release()
    }
  }
  return { keys, derived, total: tenants.length }
}

export async function runRevisionGc(
  sql: postgres.Sql,
  storage: StorageDriver,
  opts: { graceSeconds?: number; now?: number } = {},
): Promise<{ marked: number; deleted: number; failed: number }> {
  const grace = opts.graceSeconds ?? DEFAULT_GRACE_SECONDS
  const now = opts.now ?? Date.now()

  const objects = await storage.listObjects(REVISION_PREFIX) // list before reading the live keys
  const { keys: live, derived, total } = await deriveLiveRevisionKeys(sql)
  // A partial derivation must refuse: it would make a live tenant's revisions look orphaned.
  if (total === 0) throw new Error('revisions:gc refused: the tenant registry answered zero tenants — a broken read, not an empty deployment')
  if (derived !== total) throw new Error(`revisions:gc refused: derived ${derived} of ${total} tenants — the run covered less than the registry`)
  // Keys queued in storage_purge_outbox by the retention pruner below follow that queue's longer grace
  // and frozen-copy check, so skip them here.
  const pendingPurgeKeys = new Set(
    (await sql<{ s3_key: string }[]>`SELECT s3_key FROM public.storage_purge_outbox WHERE kind = 'revision_body'`).map((r) => r.s3_key),
  )
  const orphanNow = new Set(objects.filter((k) => !live.has(k) && !pendingPurgeKeys.has(k)))

  // Stage 1, mark: record any currently-orphan object (keep the earliest first_seen).
  for (const key of orphanNow) {
    await sql`INSERT INTO revision_gc_candidates (ydoc_key) VALUES (${key}) ON CONFLICT (ydoc_key) DO NOTHING`
  }

  // Stage 2: resolve each existing candidate.
  const candidates = await sql<{ ydoc_key: string; first_seen: Date }[]>`SELECT ydoc_key, first_seen FROM revision_gc_candidates`
  let deleted = 0
  let failed = 0
  for (const c of candidates) {
    if (!orphanNow.has(c.ydoc_key)) {
      // Live again, or already gone: un-mark.
      await sql`DELETE FROM revision_gc_candidates WHERE ydoc_key = ${c.ydoc_key}`
      continue
    }
    // Still orphaned: delete once past the grace window.
    if (c.first_seen.getTime() <= now - grace * 1000) {
      try {
        await storage.deleteObject(c.ydoc_key) // idempotent
      } catch (err) {
        captureError(err, { worker: 'revisions-gc', level: 'warning' }) // the mark stays, so it is retried
        console.error(`revisions:gc: failed to delete ${c.ydoc_key}, will retry next run`)
        failed++
        continue
      }
      await sql`DELETE FROM revision_gc_candidates WHERE ydoc_key = ${c.ydoc_key}`
      deleted++
    }
  }
  return { marked: orphanNow.size, deleted, failed }
}

// Retention by age: for tenants with a days cutoff, delete revisions older than `effectiveDays + 30` days
// (never a page's last one) and queue their bodies in storage_purge_outbox in the same transaction.
// Touches only Postgres. Batched per tenant, so one tenant's failure does not stop the run.
export async function pruneRetentionEligibleRevisions(
  opts: { batch?: number } = {},
): Promise<{ tenantsScanned: number; deletedRows: number; failedTenantIds: string[] }> {
  // A batch of 0 would never let the loop exit.
  const batch = Math.max(1, opts.batch ?? 100)
  const tenants = await pool<({ id: string; slug: string; isolation: string } & TenantPlanRow)[]>`
    SELECT id, slug, isolation, ${pool(TENANT_PLAN_COLUMNS)} FROM tenants`
  let deletedRows = 0
  const failedTenantIds: string[] = []
  for (const row of tenants) {
    const tenant = { id: row.id, slug: row.slug, isolation: row.isolation, plan: resolveTenantPlan(row).plan } as unknown as Tenant
    try {
      const db = await acquireTenantDb(tenant)
      try {
        while (true) {
          const doomed = await db.tx(async (tx) => {
            // The DELETE below filters on this tenant explicitly as well as relying on RLS, so it cannot
            // touch another tenant's history whichever role the process connected as.
            const [settingsRow] = await tx<{ revision_retention_days: number | null; revision_retention_max_versions: number | null }[]>`
              SELECT revision_retention_days, revision_retention_max_versions FROM tenant_settings WHERE tenant_id = ${tenant.id}`
            const resolved = resolveRevisionRetention(tenant.plan, {
              days: settingsRow?.revision_retention_days ?? null,
              maxVersions: settingsRow?.revision_retention_max_versions ?? null,
            })
            if (resolved.deleteCutoffDays == null) return [] // not enabled for this tenant
            const cutoff = new Date(Date.now() - resolved.deleteCutoffDays * 86_400_000)
            const rows = await tx<{ page_id: string; ydoc_key: string | null }[]>`
              DELETE FROM revisions WHERE tenant_id = ${tenant.id} AND id IN (
                SELECT id FROM revisions
                 WHERE tenant_id = ${tenant.id}
                   AND created_at < ${cutoff}
                   AND id NOT IN (
                     SELECT id FROM revisions r2 WHERE r2.tenant_id = ${tenant.id} AND r2.page_id = revisions.page_id
                     ORDER BY r2.created_at DESC, r2.id DESC LIMIT 1
                   )
                 LIMIT ${batch}
              )
              RETURNING page_id, ydoc_key`
            for (const r of rows) {
              if (r.ydoc_key) await enqueueStoragePurge(tx, { tenantId: tenant.id, kind: 'revision_body', s3Key: r.ydoc_key })
            }
            return rows
          })
          deletedRows += doomed.length
          if (doomed.length < batch) break // tenant drained
        }
      } finally {
        await db.release()
      }
    } catch (err) {
      failedTenantIds.push(tenant.id)
      console.error(`[revisions-gc] pruneRetentionEligibleRevisions failed for tenant ${tenant.id}:`, err)
    }
  }
  return { tenantsScanned: tenants.length, deletedRows, failedTenantIds }
}

// CLI entry: run only when invoked directly (not when imported by a test).
if (import.meta.url === `file://${process.argv[1]}`) {
  await bootErrorTracking('job:revisions-gc')
  await exitUnlessPrimary('revisions-gc')
  const adminPool = postgres(requireAdminUrl('revisions-gc'))
  try {
    // `--prune-retention`: apply tenant retention first, then run the orphan GC.
    if (process.argv.includes('--prune-retention')) {
      const r = await pruneRetentionEligibleRevisions()
      console.log(`revisions:gc — retention: ${r.tenantsScanned} tenant(s) scanned, ${r.deletedRows} revision row(s) deleted, ${r.failedTenantIds.length} tenant(s) failed${r.failedTenantIds.length ? ': ' + r.failedTenantIds.join(', ') : ''}`)
      if (r.failedTenantIds.length) process.exitCode = 1
    }
    const { marked, deleted, failed } = await runRevisionGc(adminPool, new LogicalStorageDriver())
    console.log(`revisions:gc — ${marked} orphan candidate(s) seen, ${deleted} deleted, ${failed} failed`)
    if (failed) process.exitCode = 1
  } finally {
    await adminPool.end()
    // The registry read uses the app-role pool, which must be ended too or the process lingers.
    await pool.end()
  }
}
