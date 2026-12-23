import type { Row, Sql } from 'postgres'
import { pool } from '../db/pool.js'
import { withTenantTx } from '../db/with-tenant.js'
import { claimOutboxBatch, startOutboxDrainWorker } from '../db/outbox-lease.js'
import type { StorageDriver } from './index.js'

// storage_purge_outbox records the intent to delete an S3 object in the same transaction that deletes the
// row referencing it. This module has the producer helper and the resident drain (tenant-scoped rows
// only). Tenant-less inventory rows are handled by `scripts/storage-purge-inventory.ts`.

// The kinds the database accepts (storage_purge_outbox_kind_check). A test compares this with the constraint.
export const STORAGE_PURGE_KINDS = ['attachment', 'space_icon', 'member_avatar', 'revision_body', 'import_archive', 'tenant_logo', 'data_export', 'extension_package'] as const
export type StoragePurgeKind = (typeof STORAGE_PURGE_KINDS)[number]

// Not shorter than the database backup retention, so an object a point-in-time restore may need is kept.
export const PURGE_GRACE_DAYS = 14
const GRACE = `${PURGE_GRACE_DAYS} days`

// Kinds purged without the grace: a personal data export is never referenced by restored content and is
// personal data, so it is deleted at once.
export const NO_GRACE_KINDS: readonly StoragePurgeKind[] = ['data_export']
export const graceDaysFor = (kind: StoragePurgeKind): number => (NO_GRACE_KINDS.includes(kind) ? 0 : PURGE_GRACE_DAYS)

// A promoted tenant keeps a frozen pre-promotion copy of its rows in `public`. If that copy still names
// the key, the object is not orphaned. Runs with no isolation branch: for a logical tenant the deleted
// row is already invisible in this transaction, so nothing is found.
async function frozenCopyStillReferences(tx: Sql, kind: StoragePurgeKind, tenantId: string, s3Key: string): Promise<boolean> {
  switch (kind) {
    case 'attachment': {
      const [hit] = await tx`SELECT 1 FROM public.attachments WHERE tenant_id = ${tenantId} AND s3_key = ${s3Key}`
      return hit != null
    }
    case 'space_icon': {
      const [hit] = await tx`SELECT 1 FROM public.space_settings WHERE tenant_id = ${tenantId} AND icon_image_key = ${s3Key}`
      return hit != null
    }
    case 'member_avatar': {
      const [hit] = await tx`SELECT 1 FROM public.members WHERE tenant_id = ${tenantId} AND avatar_image_key = ${s3Key}`
      return hit != null
    }
    case 'revision_body': {
      // The frozen `public.revisions` copy of a promoted tenant's pre-promotion history may name the same body.
      const [hit] = await tx`SELECT 1 FROM public.revisions WHERE tenant_id = ${tenantId} AND ydoc_key = ${s3Key}`
      return hit != null
    }
    case 'tenant_logo': {
      // A promoted tenant's frozen `public` copy may still name the logo.
      const [hit] = await tx`SELECT 1 FROM public.tenant_settings WHERE tenant_id = ${tenantId} AND logo_key = ${s3Key}`
      return hit != null
    }
    case 'data_export':
      // No per-namespace copy.
      return false
    case 'extension_package': {
      // A promoted tenant's frozen copy may still name the package.
      const [hit] = await tx`SELECT 1 FROM public.extension_installs WHERE tenant_id = ${tenantId} AND (package_key = ${s3Key} OR pending_package_key = ${s3Key})`
      return hit != null
    }
    case 'import_archive': {
      // One table for every tenant, so there is no frozen copy.
      const [hit] = await tx`SELECT 1 FROM public.imports WHERE tenant_id = ${tenantId} AND archive_key = ${s3Key}`
      return hit != null
    }
  }
}

// Records the intent to delete `s3Key`. Call with the transaction that deleted the referencing row. A read
// taken before it is unsafe: namespace schemas have no foreign keys, so the data may change in between.
// Skips the key when the frozen `public` copy still names it.
export async function enqueueStoragePurge(tx: Sql, args: { tenantId: string; kind: StoragePurgeKind; s3Key: string }): Promise<void> {
  if (await frozenCopyStillReferences(tx, args.kind, args.tenantId, args.s3Key)) return
  await tx`INSERT INTO public.storage_purge_outbox (tenant_id, kind, s3_key, source) VALUES (${args.tenantId}, ${args.kind}, ${args.s3Key}, 'producer')`
}

export interface ClaimedRow extends Row {
  id: string
  tenant_id: string
  kind: StoragePurgeKind
  s3_key: string
  source: 'producer' | 'inventory'
}

// An inventory row's key may have become referenced again since the scan, so it is re-checked against
// the tenant's own schema right before deletion. Producer rows need no re-check: they were enqueued in
// the same transaction as the delete.
async function stillReferenced(r: ClaimedRow): Promise<boolean> {
  return withTenantTx(r.tenant_id, async (sql) => {
    switch (r.kind) {
      case 'attachment': { const [hit] = await sql`SELECT 1 FROM attachments WHERE s3_key = ${r.s3_key}`; return hit != null }
      case 'space_icon': { const [hit] = await sql`SELECT 1 FROM space_settings WHERE icon_image_key = ${r.s3_key}`; return hit != null }
      case 'member_avatar': { const [hit] = await sql`SELECT 1 FROM members WHERE avatar_image_key = ${r.s3_key}`; return hit != null }
      case 'revision_body': { const [hit] = await sql`SELECT 1 FROM revisions WHERE ydoc_key = ${r.s3_key}`; return hit != null }
      case 'import_archive': { const [hit] = await sql`SELECT 1 FROM imports WHERE archive_key = ${r.s3_key}`; return hit != null }
      case 'tenant_logo': { const [hit] = await sql`SELECT 1 FROM tenant_settings WHERE logo_key = ${r.s3_key}`; return hit != null }
      case 'data_export': { const [hit] = await sql`SELECT 1 FROM member_data_exports WHERE object_name = ${r.s3_key}`; return hit != null }
      case 'extension_package': { const [hit] = await sql`SELECT 1 FROM extension_installs WHERE package_key = ${r.s3_key} OR pending_package_key = ${r.s3_key}`; return hit != null }
    }
  })
}

// The resident drain, on the shared `claimOutboxBatch` lease. `tenant_id IS NOT NULL` excludes the
// tenant-less inventory rows, which `scripts/storage-purge-inventory.ts --drain-inventory` handles.
export async function drainStoragePurgeOutbox(storage: StorageDriver, opts: { batch?: number } = {}): Promise<number> {
  const claimed = await claimOutboxBatch<ClaimedRow>({
    table: 'storage_purge_outbox',
    returning: ['id', 'tenant_id', 'kind', 's3_key', 'source'],
    batch: opts.batch ?? 100,
    extraDue: pool`AND tenant_id IS NOT NULL AND (kind IN ${pool([...NO_GRACE_KINDS])} OR created_at < now() - ${GRACE}::interval)`,
  })
  let handled = 0
  for (const r of claimed) {
    try {
      if (r.source === 'inventory' && await stillReferenced(r)) {
        await pool`DELETE FROM storage_purge_outbox WHERE id = ${r.id}` // still referenced
        handled++
        continue
      }
      await storage.deleteObject(r.s3_key) // no-op for an absent key
      await pool`DELETE FROM storage_purge_outbox WHERE id = ${r.id}`
      handled++
    } catch {
      // Leave it claimed to be retried after the stale window. One failure must not stop the batch.
    }
  }
  return handled
}

// Backlog size and oldest age, like `tupleOutboxBacklog()`.
export async function storagePurgeOutboxBacklog(): Promise<{ waiting: number; oldestAgeSeconds: number | null }> {
  const [row] = await pool<{ waiting: number; oldest: Date | null }[]>`
    SELECT count(*)::int AS waiting, min(created_at) AS oldest
    FROM storage_purge_outbox WHERE tenant_id IS NOT NULL`
  const oldest = row?.oldest ?? null
  return {
    waiting: row?.waiting ?? 0,
    oldestAgeSeconds: oldest ? Math.floor((Date.now() - oldest.getTime()) / 1000) : null,
  }
}

export function startStoragePurgeOutboxWorker(
  storage: StorageDriver,
  intervalMs: number,
  log?: (m: Record<string, unknown>) => void,
): () => void {
  return startOutboxDrainWorker(async () => {
    const drained = await drainStoragePurgeOutbox(storage)
    const backlog = await storagePurgeOutboxBacklog()
    if (log && (drained > 0 || backlog.waiting > 0)) log({ drained, ...backlog, msg: 'storage purge outbox' })
    return drained
  }, intervalMs, 'storage-purge', { external: true })
}
