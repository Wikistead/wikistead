import type { Sql } from 'postgres'
import { enqueueStoragePurge } from '../storage/purge-outbox.js'

// A workspace sweep deletes the workspace's stored data exports.
//
// `member_data_exports.object_name` is not a `*_key` column, so the manifest does not collect it. The
// rows are deleted and their objects queued on the storage purge outbox (kind 'data_export', no grace)
// in one transaction. Workspace exports are streamed, never stored, so this is the only stored kind.
// The table has no row-level security, so the statement filters by tenant_id.
export async function purgeTenantDataExports(tx: Sql, tenantId: string): Promise<number> {
  const gone = await tx<{ object_name: string | null }[]>`
    DELETE FROM member_data_exports WHERE tenant_id = ${tenantId} RETURNING object_name`
  for (const e of gone) {
    if (e.object_name) await enqueueStoragePurge(tx, { tenantId, kind: 'data_export', s3Key: e.object_name })
  }
  return gone.length
}
