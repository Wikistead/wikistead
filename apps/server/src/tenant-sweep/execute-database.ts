import type { Sql } from 'postgres'
import { deriveCascadingColumns, deriveNonCascadingColumns, derivePolymorphicTables, deriveResourceTypeTargets, type DeleteRule } from './derive.js'
import type { DoomedIds } from './manifest-keys.js'
import { purgeTenantDataExports } from './purge-exports.js'

// The database step of a tenant:reset sweep, the first of the five stores (database, OpenFGA, search,
// storage, sessions). Runs in one transaction so a failure never leaves it half-applied.
//
// Unclassifiable constraints or columns (see derive.ts) refuse the whole sweep before anything is deleted.
export class UnclassifiableSchemaError extends Error {
  constructor(public readonly reasons: readonly string[]) {
    super(`tenant-sweep refuses to run: ${reasons.length} thing(s) this walk cannot classify — ${reasons.join('; ')}`)
    this.name = 'UnclassifiableSchemaError'
  }
}

// Thrown when the manifest does not belong to the given tenant and operation.
export class ManifestMismatchError extends Error {}

const REQUIRES_EXPLICIT_STATEMENT: readonly DeleteRule[] = ['no action', 'restrict', 'set default']

export async function executeDatabaseSweep(sql: Sql, manifestId: string, tenantId: string, doomed: DoomedIds): Promise<void> {
  const [manifest] = await sql<{ tenant_id: string; operation: string }[]>`
    SELECT tenant_id, operation FROM tenant_sweep_manifests WHERE id = ${manifestId}`
  if (!manifest) throw new ManifestMismatchError(`no manifest ${manifestId}`)
  if (manifest.tenant_id !== tenantId) throw new ManifestMismatchError(`manifest ${manifestId} belongs to tenant ${manifest.tenant_id}, not ${tenantId}`)
  if (manifest.operation !== 'reset') throw new ManifestMismatchError(`manifest ${manifestId} is a '${manifest.operation}' manifest, not 'reset'`)

  const { columns: cascading, extraIdentifyingColumns } = await deriveCascadingColumns(sql)
  const { columns: nonCascading, ambiguousColumns } = await deriveNonCascadingColumns(sql, cascading)
  const polymorphicTables = await derivePolymorphicTables(sql)

  // Zero derived tables means the derivation is broken.
  const schemaFatal: string[] = [...extraIdentifyingColumns, ...ambiguousColumns.map((c) => `${c}: a non-cascading column on a table this sweep must not row-delete`)]
  if (cascading.length === 0) schemaFatal.push('deriveCascadingColumns found zero columns — the derivation query itself is likely broken')
  if (polymorphicTables.length === 0) schemaFatal.push('derivePolymorphicTables found zero tables — the derivation query itself is likely broken')

  // 'cascade' and 'set null' need no statement. A 'restrict' / 'no action' FK on spaces or pages is not
  // handled yet and refuses the sweep.
  const needsExplicit = cascading.filter((c) => REQUIRES_EXPLICIT_STATEMENT.includes(c.deleteRule))
  for (const c of needsExplicit) schemaFatal.push(`${c.table}.${c.column}: deleteRule=${c.deleteRule} has no sweep statement written for it yet`)

  if (schemaFatal.length > 0) throw new UnclassifiableSchemaError(schemaFatal)

  // Collect the resource_type values in use across all polymorphic tables before deleting anything.
  // An unknown value refuses the sweep.
  const resourceTypesByTable = new Map<string, { type: string; target: 'spaces' | 'pages' | 'tenant-exempt' }[]>()
  const unknownResourceTypes: string[] = []
  for (const table of polymorphicTables) {
    const { known, unknown } = await deriveResourceTypeTargets(sql, table, tenantId)
    resourceTypesByTable.set(table, known)
    unknownResourceTypes.push(...unknown)
  }
  if (unknownResourceTypes.length > 0) throw new UnclassifiableSchemaError(unknownResourceTypes)

  await sql.begin(async (tx) => {
    // Non-cascading columns first. They have no FK, so the order does not matter.
    for (const col of nonCascading) {
      const ids = col.target === 'spaces' ? doomed.spaceIds : doomed.pageIds
      if (ids.length === 0) continue
      await tx.unsafe(`DELETE FROM ${col.table} WHERE tenant_id = $1 AND ${col.column} = ANY($2)`, [tenantId, [...ids]])
    }

    // Polymorphic tables: one statement per resource_type, matched against that type's own id set.
    // Tenant-level rows are never touched.
    for (const table of polymorphicTables) {
      for (const { type, target } of resourceTypesByTable.get(table) ?? []) {
        if (target === 'tenant-exempt') continue
        const ids = target === 'spaces' ? doomed.spaceIds : doomed.pageIds
        if (ids.length === 0) continue
        await tx.unsafe(`DELETE FROM ${table} WHERE tenant_id = $1 AND resource_type = $2 AND resource_id = ANY($3)`, [tenantId, type, [...ids]])
      }
    }

    // Every page is deleted, in kept spaces too. Dependent rows cascade, and spaces.home_page_id is set to NULL.
    if (doomed.pageIds.length > 0) {
      await tx`DELETE FROM pages WHERE tenant_id = ${tenantId} AND id = ANY(${[...doomed.pageIds]})`
    }
    // Only the doomed spaces. Their pages are already gone.
    if (doomed.spaceIds.length > 0) {
      await tx`DELETE FROM spaces WHERE tenant_id = ${tenantId} AND id = ANY(${[...doomed.spaceIds]})`
    }

    // Stored data exports: rows deleted and objects queued for purge in the same transaction.
    await purgeTenantDataExports(tx as unknown as Sql, tenantId)

    // Check the row count so a missing progress row is not reported as success.
    const updated = await tx`UPDATE tenant_sweep_progress SET database_done = true, updated_at = now() WHERE manifest_id = ${manifestId}`
    if (updated.count !== 1) throw new ManifestMismatchError(`expected exactly one progress row for manifest ${manifestId}, updated ${updated.count}`)
  })
}
