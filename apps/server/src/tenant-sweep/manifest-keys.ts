import type { Queryable } from './derive.js'
import { UnclassifiableSchemaError } from './execute-database.js'

// The storage keys `tenant_sweep_manifests.storage_keys` must hold before a reset destroys anything:
// every S3 key a swept row points at, derived from the key-bearing columns. A key shape that
// embeds the tenant id would miss space icons and member avatars.
//
// Scoped to tenant:reset. `members.avatar_image_key` and `tenant_settings.logo_key` are excluded: a
// reset keeps the tenant's members and settings row. Full removal (removal.ts) collects those too.

export interface DoomedIds {
  // A kept space keeps its row and settings, but its pages are swept too.
  /** Spaces not on the keep-list. Their rows and `space_settings` (icon key) are swept. */
  spaceIds: readonly string[]
  /** Every page, in kept spaces too. */
  pageIds: readonly string[]
}

// The SELECTs below are hand-written, so an unclassified `_key` column in the schema refuses the sweep.
// Columns ending in `_key` that are not storage keys are listed here with the reason.
export const STORAGE_KEY_NAMED_EXCLUSIONS: readonly { table: string; column: string; reason: string }[] = [
  { table: 'email_outbox', column: 'fold_key', reason: 'a dedup/collapse key for queued email (migration 089), not a storage pointer' },
  { table: 'member_passkeys', column: 'public_key', reason: 'a WebAuthn COSE public key (migration 119), not a storage pointer' },
  { table: 'operator_console_passkeys', column: 'public_key', reason: 'an operator console WebAuthn COSE public key on a global, tenant-less table, not a storage pointer' },
  { table: 'space_settings', column: 'accent_key', reason: 'a branding accent-color token (migration 018), not a storage pointer' },
  { table: 'tenant_settings', column: 'accent_key', reason: 'a branding accent-color token (migration 019), not a storage pointer' },
]

// The four columns `collectResetStorageKeys` below actually queries today.
const RESET_COVERED_STORAGE_KEY_COLUMNS: ReadonlySet<string> = new Set([
  'attachments.s3_key',
  'imports.archive_key',
  'revisions.ydoc_key',
  'space_settings.icon_image_key',
])

// Storage-key columns a reset does not query (see each entry).
const RESET_DEFERRED_STORAGE_KEY_COLUMNS: ReadonlySet<string> = new Set([
  'members.avatar_image_key',
  'tenant_settings.logo_key',
  'revision_gc_candidates.ydoc_key',
  // GC bookkeeping with no page/space link to tell kept from doomed.
  'storage_purge_outbox.s3_key',
  // Workspace configuration, kept by a reset. Full removal purges them.
  'extension_installs.package_key',
  'extension_installs.pending_package_key',
])

export async function deriveStorageKeyColumns(sql: Queryable): Promise<{ covered: string[]; deferred: string[]; unknown: string[] }> {
  const rows = await sql<{ table_name: string; column_name: string }[]>`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name ~ '_key$'
    ORDER BY table_name, column_name`

  const excludedKeys = new Set(STORAGE_KEY_NAMED_EXCLUSIONS.map((e) => `${e.table}.${e.column}`))
  const covered: string[] = []
  const deferred: string[] = []
  const unknown: string[] = []
  for (const r of rows) {
    const key = `${r.table_name}.${r.column_name}`
    if (excludedKeys.has(key)) continue
    if (RESET_COVERED_STORAGE_KEY_COLUMNS.has(key)) { covered.push(key); continue }
    if (RESET_DEFERRED_STORAGE_KEY_COLUMNS.has(key)) { deferred.push(key); continue }
    unknown.push(key)
  }
  return { covered, deferred, unknown }
}

export async function collectResetStorageKeys(sql: Queryable, tenantId: string, doomed: DoomedIds): Promise<string[]> {
  // An unclassified `_key` column refuses the manifest write.
  const { covered, unknown } = await deriveStorageKeyColumns(sql)
  if (unknown.length > 0) throw new UnclassifiableSchemaError(unknown)
  if (covered.length !== RESET_COVERED_STORAGE_KEY_COLUMNS.size) {
    throw new UnclassifiableSchemaError([`deriveStorageKeyColumns found ${covered.length} covered column(s), expected ${RESET_COVERED_STORAGE_KEY_COLUMNS.size} — the derivation query itself is likely broken`])
  }

  const keys: string[] = []

  if (doomed.pageIds.length > 0) {
    const attachments = await sql<{ s3_key: string }[]>`
      SELECT s3_key FROM attachments WHERE tenant_id = ${tenantId} AND page_id = ANY(${doomed.pageIds})`
    keys.push(...attachments.map((r) => r.s3_key))

    const revisions = await sql<{ ydoc_key: string }[]>`
      SELECT ydoc_key FROM revisions
      WHERE tenant_id = ${tenantId} AND page_id = ANY(${doomed.pageIds}) AND ydoc_key IS NOT NULL`
    keys.push(...revisions.map((r) => r.ydoc_key))
  }

  if (doomed.spaceIds.length > 0) {
    const icons = await sql<{ icon_image_key: string }[]>`
      SELECT icon_image_key FROM space_settings
      WHERE tenant_id = ${tenantId} AND space_id = ANY(${doomed.spaceIds}) AND icon_image_key IS NOT NULL`
    keys.push(...icons.map((r) => r.icon_image_key))
  }

  // The database step deletes imports matching either `space_id` or `parent_page_id`, so match the union.
  if (doomed.spaceIds.length > 0 || doomed.pageIds.length > 0) {
    const archives = await sql<{ archive_key: string }[]>`
      SELECT archive_key FROM imports
      WHERE tenant_id = ${tenantId}
        AND (space_id = ANY(${[...doomed.spaceIds]}) OR parent_page_id = ANY(${[...doomed.pageIds]}))
        AND archive_key IS NOT NULL`
    keys.push(...archives.map((r) => r.archive_key))
  }

  // `revision_gc_candidates` is not queried: it has no tenant or page link. `revisions:gc` collects those.
  return keys
}
