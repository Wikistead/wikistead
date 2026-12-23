import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'
import { deriveCascadingColumns, deriveNonCascadingColumns, derivePolymorphicTables, deriveResourceTypeTargets, NAMED_EXCLUSIONS } from '../tenant-sweep/derive.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)

describe('tenant-sweep schema derivation', () => {
  it('finds cascading columns, each with one identifying column', async () => {
    const { columns, extraIdentifyingColumns } = await deriveCascadingColumns(admin)
    console.log(`[derive] cascading columns: ${columns.length}`)
    expect(columns.length, 'no cascading columns found').toBeGreaterThan(0)
    expect(extraIdentifyingColumns, 'constraints with more than one non-tenant_id column').toEqual([])
    // spot-check a few known cascades
    expect(columns).toContainEqual(expect.objectContaining({ table: 'pages', column: 'space_id', target: 'spaces', deleteRule: 'cascade' }))
    expect(columns).toContainEqual(expect.objectContaining({ table: 'attachments', column: 'page_id', target: 'pages', deleteRule: 'cascade' }))
    // spaces.home_page_id is ON DELETE SET NULL (migration 071): the space row survives and Postgres
    // clears the pointer, so it is neither a cascade nor a column needing an explicit DELETE.
    expect(columns).toContainEqual(expect.objectContaining({ table: 'spaces', column: 'home_page_id', deleteRule: 'set null' }))
  })

  it('finds non-cascading columns, minus exclusions, with no ambiguous ones', async () => {
    const { columns: cascading } = await deriveCascadingColumns(admin)
    const { columns: nonCascading, ambiguousColumns } = await deriveNonCascadingColumns(admin, cascading)
    console.log(`[derive] non-cascading columns: ${nonCascading.length}`)
    expect(nonCascading.length, 'no non-cascading columns found').toBeGreaterThan(0)
    expect(ambiguousColumns, "unexpected ambiguous columns on spaces/pages/tenants").toEqual([])
    for (const c of nonCascading) expect(c.deleteRule).toBe('no action')
    // each exclusion must match a real column
    expect(nonCascading.find((c) => c.table === 'api_keys' && c.column === 'space_ids')).toBeUndefined()
    expect(nonCascading.find((c) => c.table === 'templates' && c.column === 'space_id')).toBeUndefined()
    expect(nonCascading.find((c) => c.table === 'templates' && c.column === 'source_page_id')).toBeUndefined()
    // a TEXT id with no FK is still found: imports.space_id (migration 124) has no FK and is not excluded
    expect(nonCascading).toContainEqual(expect.objectContaining({ table: 'imports', column: 'space_id' }))
  })

  // SURVIVING_TABLES must catch a dropped FK. The FK is dropped inside a transaction that always rolls
  // back, and the walk runs on that connection.
  it('reports home_page_id as ambiguous when its FK is dropped', async () => {
    await admin.begin(async (tx) => {
      await tx`ALTER TABLE spaces DROP CONSTRAINT spaces_home_page_fk`
      const { columns: cascadingInTx } = await deriveCascadingColumns(tx)
      const { columns: nonCascadingInTx, ambiguousColumns } = await deriveNonCascadingColumns(tx, cascadingInTx)
      expect(nonCascadingInTx.find((c) => c.table === 'spaces' && c.column === 'home_page_id'),
        'guard keeps the kept space out of row deletion').toBeUndefined()
      expect(ambiguousColumns).toContain('spaces.home_page_id')
      throw new Error('rollback: never commit the dropped constraint') // sql.begin rolls back on throw
    }).catch((e: unknown) => {
      if (!(e instanceof Error) || e.message !== 'rollback: never commit the dropped constraint') throw e
    })
    // the schema is unchanged after the rollback
    const [restored] = await admin<{ conname: string }[]>`SELECT conname FROM pg_constraint WHERE conname = 'spaces_home_page_fk'`
    expect(restored, 'constraint should still exist').toBeDefined()
  })

  // Each named exclusion must match an existing column.
  it.each(NAMED_EXCLUSIONS)('$table.$column exists in the raw column walk the exclusion is filtering', async ({ table, column }) => {
    const raw = await admin<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ${table} AND column_name = ${column}`
    expect(raw.length, 'excluded column should exist').toBe(1)
  })

  it('finds all five (resource_type, resource_id) tables in the current schema', async () => {
    const tables = await derivePolymorphicTables(admin)
    console.log(`[derive] polymorphic tables: ${tables.length}`)
    expect(tables.length, 'no polymorphic tables found').toBeGreaterThan(0)
    expect(tables.sort()).toEqual(['group_role_mappings', 'member_pins', 'role_assignments', 'share_links', 'watches'])
    // the two that hold tenant-level grants
    expect(tables).toEqual(expect.arrayContaining(['role_assignments', 'group_role_mappings']))
  })

  describe('deriveResourceTypeTargets', () => {
    const TENANT = 'tenant_tsweeprt'
    afterAll(async () => {
      await admin.unsafe(`DELETE FROM watches WHERE tenant_id = '${TENANT}'`).catch(() => {})
      await admin`DELETE FROM tenants WHERE id = ${TENANT}`.catch(() => {})
    })

    it("maps a 'subtree' watch to the 'pages' target", async () => {
      await admin`INSERT INTO tenants (id, slug, plan) VALUES (${TENANT}, 'tsweeprt', 'business')
        ON CONFLICT (slug) DO UPDATE SET plan = EXCLUDED.plan`
      await admin`INSERT INTO watches (id, tenant_id, member_sub, resource_type, resource_id)
        VALUES ('w_tsweeprt_subtree', ${TENANT}, 'dev-user', 'subtree', 'page_tsweeprt_ancestor')
        ON CONFLICT (id) DO NOTHING`
      await admin`INSERT INTO watches (id, tenant_id, member_sub, resource_type, resource_id)
        VALUES ('w_tsweeprt_space', ${TENANT}, 'dev-user', 'space', 'space_tsweeprt')
        ON CONFLICT (id) DO NOTHING`

      const { known, unknown } = await deriveResourceTypeTargets(admin, 'watches', TENANT)
      expect(unknown).toEqual([])
      expect(known.sort((a, b) => a.type.localeCompare(b.type))).toEqual([
        { type: 'space', target: 'spaces' },
        { type: 'subtree', target: 'pages' },
      ])
    })

    it('returns an empty result for a tenant with no rows', async () => {
      const { known, unknown } = await deriveResourceTypeTargets(admin, 'member_pins', TENANT)
      expect(known).toEqual([])
      expect(unknown).toEqual([])
    })

    it('never reports a known RESOURCE_TYPE_TARGETS value as unknown', async () => {
      const { unknown } = await deriveResourceTypeTargets(admin, 'watches', TENANT)
      expect(unknown).toEqual([])
    })
  })
})
