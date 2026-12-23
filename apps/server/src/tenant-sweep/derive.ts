import type { Sql, TransactionSql } from 'postgres'

// The derive functions only read, so they accept a transaction handle as well as a pool.
export type Queryable = Sql | TransactionSql

// Which rows tenant:reset must touch when it empties a space or page: only tables that reference a space
// or page. Derived from the schema, so a new table with a `page_id` column is picked up automatically.

// Mirrors `pg_constraint.confdeltype`. SET NULL (e.g. `spaces_home_page_fk`) needs no explicit delete.
export type DeleteRule = 'cascade' | 'set null' | 'set default' | 'restrict' | 'no action'
const DELETE_RULES: Record<string, DeleteRule> = { c: 'cascade', n: 'set null', d: 'set default', r: 'restrict', a: 'no action' }

export interface SweepColumn {
  table: string
  column: string
  target: 'spaces' | 'pages'
  /** What Postgres does to this column when the referenced row is deleted.
   * 'cascade' and 'set null' need no explicit statement. 'restrict' / 'no action' / 'set default' block
   * the parent delete, so the referencing rows must be deleted first. */
  deleteRule: DeleteRule
  constraintName: string
}

// Foreign keys to spaces/pages are compound with `tenant_id`, and the single other column identifies the row.
// Constraints of any other shape are reported in `extraIdentifyingColumns`, which callers must treat as
// fatal because those constraints are missing from `columns`.
export async function deriveCascadingColumns(sql: Queryable): Promise<{ columns: SweepColumn[]; extraIdentifyingColumns: string[] }> {
  const rows = await sql<{
    constraint_name: string
    table_name: string
    target_table: string
    delete_rule: string
    columns: string[]
  }[]>`
    SELECT
      con.conname AS constraint_name,
      con.conrelid::regclass::text AS table_name,
      con.confrelid::regclass::text AS target_table,
      con.confdeltype AS delete_rule,
      array_agg(att.attname ORDER BY ck.ord) AS columns
    FROM pg_constraint con
    JOIN unnest(con.conkey) WITH ORDINALITY AS ck(attnum, ord) ON true
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ck.attnum
    WHERE con.contype = 'f' AND con.confrelid IN ('spaces'::regclass, 'pages'::regclass)
    GROUP BY con.conname, con.conrelid, con.confrelid, con.confdeltype
    ORDER BY table_name, constraint_name`

  const columns: SweepColumn[] = []
  const extraIdentifyingColumns: string[] = []
  for (const r of rows) {
    const idCols = r.columns.filter((c) => c !== 'tenant_id')
    if (idCols.length !== 1) {
      extraIdentifyingColumns.push(`${r.table_name}[${r.constraint_name}]: ${r.columns.join(',')}`)
      continue
    }
    const deleteRule = DELETE_RULES[r.delete_rule]
    if (!deleteRule) { extraIdentifyingColumns.push(`${r.table_name}[${r.constraint_name}]: unrecognised confdeltype ${JSON.stringify(r.delete_rule)}`); continue }
    columns.push({
      table: r.table_name,
      column: idCols[0],
      target: r.target_table === 'spaces' ? 'spaces' : 'pages',
      deleteRule,
      constraintName: r.constraint_name,
    })
  }
  return { columns, extraIdentifyingColumns }
}

// Id columns that are intentionally allowed to go stale. The schema cannot express this, so they are
// listed. `api_keys.space_ids`: removing an id would widen the key's reach. The polymorphic grant tables
// are swept by resource_type instead. Templates are self-contained snapshots that outlive their source.
export const NAMED_EXCLUSIONS: readonly { table: string; column: string; reason: string }[] = [
  { table: 'api_keys', column: 'space_ids', reason: 'meant to go stale — migration 009: NULL = unconfined, removing an id widens the key' },
  { table: 'role_assignments', column: 'resource_id', reason: 'polymorphic — swept via resource_type, see POLYMORPHIC_TABLES' },
  { table: 'group_role_mappings', column: 'resource_id', reason: 'polymorphic — swept via resource_type, see POLYMORPHIC_TABLES' },
  { table: 'tenant_sweep_manifests', column: 'keep_space_ids', reason: "this walk's own infrastructure (migration 135) — names the keep-list, is not a row to sweep" },
  { table: 'templates', column: 'space_id', reason: 'migration 051: "no FK action (space delete degrades to owner/admin visibility, snapshot stays)" — a template is a frozen, self-contained snapshot by design' },
  { table: 'templates', column: 'source_page_id', reason: 'migration 051: "provenance only: no FK / no cascade (source may be edited/deleted)" — same snapshot design as space_id above' },
]

// Never delete rows of these tables through a non-cascading column: kept spaces must survive, pages
// have their own delete step, and a reset never removes the tenant. Otherwise e.g. `spaces.home_page_id`
// could delete a kept space.
const SURVIVING_TABLES: ReadonlySet<string> = new Set(['spaces', 'pages', 'tenants'])

// Columns named like a space or page id but without a foreign key. Nothing cascades them, so they need
// an explicit delete. Such a column on a `SURVIVING_TABLES` table is reported as ambiguous instead.
export async function deriveNonCascadingColumns(sql: Queryable, cascading: readonly SweepColumn[]): Promise<{ columns: SweepColumn[]; ambiguousColumns: string[] }> {
  // `s?$` also matches plural columns such as `api_keys.space_ids`. `(^|_)` keeps `workspace_id` out.
  const rows = await sql<{ table_name: string; column_name: string }[]>`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND (column_name ~ '(^|_)page_ids?$' OR column_name ~ '(^|_)space_ids?$')
    ORDER BY table_name, column_name`

  const cascadingKeys = new Set(cascading.map((c) => `${c.table}.${c.column}`))
  const excludedKeys = new Set(NAMED_EXCLUSIONS.map((e) => `${e.table}.${e.column}`))
  const columns: SweepColumn[] = []
  const ambiguousColumns: string[] = []
  for (const r of rows) {
    const key = `${r.table_name}.${r.column_name}`
    if (cascadingKeys.has(key) || excludedKeys.has(key)) continue
    if (SURVIVING_TABLES.has(r.table_name)) { ambiguousColumns.push(key); continue }
    columns.push({
      table: r.table_name,
      column: r.column_name,
      target: /space_ids?$/.test(r.column_name) ? 'spaces' : 'pages',
      deleteRule: 'no action', // no FK: the sweep must delete explicitly
      constraintName: '',
    })
  }
  return { columns, ambiguousColumns }
}

// Tables with a polymorphic (`resource_type`, `resource_id`) pair, which cannot have a foreign key.
// Some also hold tenant-level rows that must survive. Callers must match each resource_type against its
// own doomed id set (see DoomedIds in manifest-keys.ts), since a kept space keeps its rows.
export async function derivePolymorphicTables(sql: Queryable): Promise<string[]> {
  const rows = await sql<{ table_name: string }[]>`
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'resource_type'
      AND table_name IN (
        SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'resource_id')
    ORDER BY table_name`
  return rows.map((r) => r.table_name)
}

// Every known `resource_type` and what it points at. Listed by hand because most tables enforce the
// values only in application code. An unknown value found in a tenant's rows refuses the sweep.
export const RESOURCE_TYPE_TARGETS: Readonly<Record<string, 'spaces' | 'pages' | 'tenant-exempt'>> = {
  space: 'spaces',
  page: 'pages',
  subtree: 'pages', // resource_id is the ancestor page's id
  tenant: 'tenant-exempt', // tenant-level grants, which must survive
}

// The resource_type values this tenant's rows use in one table, mapped to targets, plus any unknown
// values (fatal for the caller).
export async function deriveResourceTypeTargets(sql: Queryable, table: string, tenantId: string): Promise<{ known: { type: string; target: 'spaces' | 'pages' | 'tenant-exempt' }[]; unknown: string[] }> {
  const rows = await sql.unsafe<{ resource_type: string }[]>(
    `SELECT DISTINCT resource_type FROM ${table} WHERE tenant_id = $1`, [tenantId],
  )
  const known: { type: string; target: 'spaces' | 'pages' | 'tenant-exempt' }[] = []
  const unknown: string[] = []
  for (const r of rows) {
    const target = RESOURCE_TYPE_TARGETS[r.resource_type]
    if (target) known.push({ type: r.resource_type, target })
    else unknown.push(`${table}.resource_type = ${JSON.stringify(r.resource_type)}`)
  }
  return { known, unknown }
}
