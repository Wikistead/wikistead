import type { OpenFgaClient } from '@openfga/sdk'
import type { Sql } from 'postgres'
import { deleteObjectTuples } from '@wikistead/authz'
import { ManifestMismatchError } from './execute-database.js'

// The OpenFGA step of a tenant:reset sweep (second of five stores). Reads the object ids recorded in
// the manifest, since the rows are already gone. OpenFGA has no shared transaction, so progress is
// tracked per store. `deleteObjectTuples` is idempotent, so the step can simply be re-run.
export async function executeFgaSweep(sql: Sql, fga: OpenFgaClient, manifestId: string, tenantId: string, operation: 'reset' | 'remove' = 'reset'): Promise<void> {
  const [manifest] = await sql<{ tenant_id: string; operation: string; fga_object_ids: string[] }[]>`
    SELECT tenant_id, operation, fga_object_ids FROM tenant_sweep_manifests WHERE id = ${manifestId}`
  if (!manifest) throw new ManifestMismatchError(`no manifest ${manifestId}`)
  if (manifest.tenant_id !== tenantId) throw new ManifestMismatchError(`manifest ${manifestId} belongs to tenant ${manifest.tenant_id}, not ${tenantId}`)
  if (manifest.operation !== operation) throw new ManifestMismatchError(`manifest ${manifestId} is a '${manifest.operation}' manifest, not '${operation}'`)

  for (const object of manifest.fga_object_ids) {
    await deleteObjectTuples(fga, object)
  }

  const updated = await sql`UPDATE tenant_sweep_progress SET fga_done = true, updated_at = now() WHERE manifest_id = ${manifestId}`
  if (updated.count !== 1) throw new ManifestMismatchError(`expected exactly one progress row for manifest ${manifestId}, updated ${updated.count}`)
}
