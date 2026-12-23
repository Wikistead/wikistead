import type { Sql } from 'postgres'
import type { SearchDriver } from '@wikistead/hooks'
import { ManifestMismatchError } from './execute-database.js'

// The search step of a tenant:reset sweep (third of five stores). Deletes the page ids recorded in the
// manifest. Deleting a missing document is a no-op, so the step can be re-run.
export async function executeSearchSweep(sql: Sql, driver: SearchDriver, manifestId: string, tenantId: string, operation: 'reset' | 'remove' = 'reset'): Promise<void> {
  const [manifest] = await sql<{ tenant_id: string; operation: string; search_document_ids: string[] }[]>`
    SELECT tenant_id, operation, search_document_ids FROM tenant_sweep_manifests WHERE id = ${manifestId}`
  if (!manifest) throw new ManifestMismatchError(`no manifest ${manifestId}`)
  if (manifest.tenant_id !== tenantId) throw new ManifestMismatchError(`manifest ${manifestId} belongs to tenant ${manifest.tenant_id}, not ${tenantId}`)
  if (manifest.operation !== operation) throw new ManifestMismatchError(`manifest ${manifestId} is a '${manifest.operation}' manifest, not '${operation}'`)

  for (const pageId of manifest.search_document_ids) {
    await driver.deleteDoc(pageId)
  }

  const updated = await sql`UPDATE tenant_sweep_progress SET search_done = true, updated_at = now() WHERE manifest_id = ${manifestId}`
  if (updated.count !== 1) throw new ManifestMismatchError(`expected exactly one progress row for manifest ${manifestId}, updated ${updated.count}`)
}
