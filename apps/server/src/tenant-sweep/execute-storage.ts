import type { Sql } from 'postgres'
import type { StorageDriver } from '../storage/index.js'
import { ManifestMismatchError } from './execute-database.js'

// The storage step of a tenant:reset sweep (fourth of five stores). Deletes the keys recorded in the
// manifest before the rows were deleted. Deleting a missing key is a no-op, so the step can be re-run.
export async function executeStorageSweep(sql: Sql, driver: StorageDriver, manifestId: string, tenantId: string): Promise<void> {
  const [manifest] = await sql<{ tenant_id: string; operation: string; storage_keys: string[] }[]>`
    SELECT tenant_id, operation, storage_keys FROM tenant_sweep_manifests WHERE id = ${manifestId}`
  if (!manifest) throw new ManifestMismatchError(`no manifest ${manifestId}`)
  if (manifest.tenant_id !== tenantId) throw new ManifestMismatchError(`manifest ${manifestId} belongs to tenant ${manifest.tenant_id}, not ${tenantId}`)
  if (manifest.operation !== 'reset') throw new ManifestMismatchError(`manifest ${manifestId} is a '${manifest.operation}' manifest, not 'reset'`)

  for (const key of manifest.storage_keys) {
    await driver.deleteObject(key)
  }

  const updated = await sql`UPDATE tenant_sweep_progress SET storage_done = true, updated_at = now() WHERE manifest_id = ${manifestId}`
  if (updated.count !== 1) throw new ManifestMismatchError(`expected exactly one progress row for manifest ${manifestId}, updated ${updated.count}`)
}
