import type { Sql } from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import type { SearchDriver } from '@wikistead/hooks'
import type { StorageDriver } from '../storage/index.js'
import { executeDatabaseSweep, ManifestMismatchError } from './execute-database.js'
import { executeFgaSweep } from './execute-fga.js'
import { executeSearchSweep } from './execute-search.js'
import { executeStorageSweep } from './execute-storage.js'
import type { DoomedIds } from './manifest-keys.js'

// Runs the store steps a manifest has not completed: database, fga, search, storage. sessions_done has no
// reset step yet. Each step is idempotent, so a resumed run is safe. Two concurrent runs of the same
// manifest cannot corrupt data but may hit a transient FGA error.
//
// The database step runs first, so a crash never leaves rows whose tuples and objects are already gone.
// The manifest is kept: sessions are not swept, so the sweep is not complete.
export interface RunSweepDeps {
  fga: OpenFgaClient
  search: SearchDriver
  storage: StorageDriver
}

export async function runResetSweep(sql: Sql, deps: RunSweepDeps, manifestId: string, tenantId: string, doomed: DoomedIds): Promise<void> {
  const [progress] = await sql<{ database_done: boolean; fga_done: boolean; search_done: boolean; storage_done: boolean }[]>`
    SELECT database_done, fga_done, search_done, storage_done FROM tenant_sweep_progress WHERE manifest_id = ${manifestId}`
  if (!progress) throw new ManifestMismatchError(`no progress row for manifest ${manifestId}`)

  if (!progress.database_done) await executeDatabaseSweep(sql, manifestId, tenantId, doomed)
  if (!progress.fga_done) await executeFgaSweep(sql, deps.fga, manifestId, tenantId)
  if (!progress.search_done) await executeSearchSweep(sql, deps.search, manifestId, tenantId)
  if (!progress.storage_done) await executeStorageSweep(sql, deps.storage, manifestId, tenantId)
}
