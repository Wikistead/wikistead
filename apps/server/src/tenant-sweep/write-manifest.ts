import { computeDoomedIds } from './doomed-ids.js'
import { collectResetStorageKeys, type DoomedIds } from './manifest-keys.js'
import { collectResetFgaObjectIds } from './manifest-fga.js'
import type { Queryable } from './derive.js'

// Writes the reset manifest from the collectors before anything is destroyed. The executor reads only
// this. search_document_ids is `doomed.pageIds`, since page ids are the search documents' keys.
//
// One unfinished reset per tenant is enforced by `resetTenant` via `tenantResetLockKey`, so a direct
// caller must hold that lock.
export interface ResetManifestResult {
  manifestId: string
  doomed: DoomedIds
}

export async function writeResetManifest(sql: Queryable, tenantId: string, keepSpaceIds: readonly string[]): Promise<ResetManifestResult> {
  const doomed = await computeDoomedIds(sql, tenantId, keepSpaceIds)
  const storageKeys = await collectResetStorageKeys(sql, tenantId, doomed)
  const fgaObjectIds = collectResetFgaObjectIds(doomed)
  const searchDocumentIds = doomed.pageIds

  // One statement, so a manifest is never written without its progress row.
  const [row] = await sql<{ manifest_id: string }[]>`
    WITH manifest AS (
      INSERT INTO tenant_sweep_manifests
        (tenant_id, operation, keep_space_ids, fga_object_ids, storage_keys, search_document_ids)
      VALUES (${tenantId}, 'reset', ${[...keepSpaceIds]}, ${fgaObjectIds}, ${storageKeys}, ${[...searchDocumentIds]})
      RETURNING id
    )
    INSERT INTO tenant_sweep_progress (manifest_id)
    SELECT id FROM manifest
    RETURNING manifest_id`

  return { manifestId: row.manifest_id, doomed }
}
