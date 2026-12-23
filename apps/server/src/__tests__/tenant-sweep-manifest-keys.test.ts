// collectResetStorageKeys: the S3 keys of spaces and pages a reset will empty. Integration test
// (Postgres) with one kept and one doomed space. A kept space keeps its row, settings and share links
// but its pages are swept, so its page keys are expected and its icon and import archive keys are not.
import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'
import { collectResetStorageKeys, deriveStorageKeyColumns } from '../tenant-sweep/manifest-keys.js'
import { UnclassifiableSchemaError } from '../tenant-sweep/execute-database.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_tsweepmk'

afterAll(async () => {
  for (const tbl of ['attachments', 'revisions', 'space_settings', 'imports', 'pages', 'spaces']) {
    await admin.unsafe(`DELETE FROM ${tbl} WHERE tenant_id = '${TENANT}'`).catch(() => {})
  }
  await admin`DELETE FROM tenants WHERE id = ${TENANT}`.catch(() => {})
  await admin.end()
})

describe('collectResetStorageKeys', () => {
  it('collects a kept space\'s page keys but not its space-level keys', async () => {
    await admin`INSERT INTO tenants (id, slug, plan) VALUES (${TENANT}, 'tsweepmk', 'business')
      ON CONFLICT (slug) DO UPDATE SET plan = EXCLUDED.plan`

    const kept = { space: 'space_tsweepmk_kept', page: 'page_tsweepmk_kept' }
    const doomed = { space: 'space_tsweepmk_doomed', page: 'page_tsweepmk_doomed' }

    for (const s of [kept, doomed]) {
      await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${s.space}, ${TENANT}, ${s.space})
        ON CONFLICT (id) DO NOTHING`
      await admin`INSERT INTO pages (id, tenant_id, space_id, title, ydoc)
        VALUES (${s.page}, ${TENANT}, ${s.space}, ${s.page}, ${Buffer.from([])})
        ON CONFLICT (id) DO NOTHING`
      await admin`INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, size_bytes, s3_key, status)
        VALUES (${s.page + '_att'}, ${TENANT}, ${s.page}, 'f.png', 'image/png', 10, ${s.space + '/att-key'}, 'confirmed')
        ON CONFLICT (id) DO NOTHING`
      await admin`INSERT INTO revisions (id, tenant_id, page_id, title, created_by, ydoc_key)
        VALUES (${s.page + '_rev'}, ${TENANT}, ${s.page}, ${s.page}, 'user:dev-user', ${s.space + '/rev-key'})
        ON CONFLICT (id) DO NOTHING`
      await admin`INSERT INTO space_settings (space_id, tenant_id, icon_image_key)
        VALUES (${s.space}, ${TENANT}, ${s.space + '/icon-key'})
        ON CONFLICT (space_id) DO UPDATE SET icon_image_key = EXCLUDED.icon_image_key`
    }
    await admin`INSERT INTO imports (id, tenant_id, space_id, executor_sub, archive_key)
      VALUES (${'import_tsweepmk_doomed'}, ${TENANT}, ${doomed.space}, 'user:dev-user', ${doomed.space + '/archive-key'})
      ON CONFLICT (id) DO NOTHING`
    await admin`INSERT INTO imports (id, tenant_id, space_id, executor_sub, archive_key)
      VALUES (${'import_tsweepmk_kept'}, ${TENANT}, ${kept.space}, 'user:dev-user', ${kept.space + '/archive-key'})
      ON CONFLICT (id) DO NOTHING`

    // both pages are in pageIds, but only the doomed space is in spaceIds
    const keys = await collectResetStorageKeys(admin, TENANT, {
      spaceIds: [doomed.space],
      pageIds: [doomed.page, kept.page],
    })

    expect(keys.sort()).toEqual([
      `${doomed.space}/archive-key`,
      `${doomed.space}/att-key`,
      `${doomed.space}/icon-key`,
      `${doomed.space}/rev-key`,
      `${kept.space}/att-key`,
      `${kept.space}/rev-key`,
    ].sort())
    // the kept space's settings-level keys (icon, import archive) must not appear
    expect(keys).not.toContain(`${kept.space}/icon-key`)
    expect(keys).not.toContain(`${kept.space}/archive-key`)
  })

  it('returns an empty list for an empty doomed set (nothing to sweep)', async () => {
    const keys = await collectResetStorageKeys(admin, TENANT, { spaceIds: [], pageIds: [] })
    expect(keys).toEqual([])
  })

  // The four queries are hand-written, so `deriveStorageKeyColumns` reads the schema and a new `_key`
  // column fails here until it is classified.
  it('deriveStorageKeyColumns finds 4 covered, 6 deferred and no unknown columns', async () => {
    const { covered, deferred, unknown } = await deriveStorageKeyColumns(admin)
    console.log(`[manifest-keys] storage-key columns: ${covered.length} covered, ${deferred.length} deferred, ${unknown.length} unknown`)
    expect(unknown, 'unclassified _key columns').toEqual([])
    expect(covered.sort()).toEqual(['attachments.s3_key', 'imports.archive_key', 'revisions.ydoc_key', 'space_settings.icon_image_key'].sort())
    // storage_purge_outbox.s3_key and revision_gc_candidates.ydoc_key are GC bookkeeping. Extension
    // packages are workspace configuration that a reset keeps.
    expect(deferred.sort()).toEqual(['members.avatar_image_key', 'tenant_settings.logo_key', 'revision_gc_candidates.ydoc_key', 'storage_purge_outbox.s3_key',
      'extension_installs.package_key', 'extension_installs.pending_package_key'].sort())
    // each exclusion must match a real column
    expect(covered).not.toContain('email_outbox.fold_key')
    expect(covered).not.toContain('member_passkeys.public_key')
    expect(covered).not.toContain('space_settings.accent_key')
    expect(covered).not.toContain('tenant_settings.accent_key')
  })

  // An unclassified `_key` column must make the manifest write fail. The column is added in a
  // transaction that always rolls back (as in tenant-sweep-derive.test.ts).
  it('fails on an unclassified _key column', async () => {
    await admin.begin(async (tx) => {
      await tx`ALTER TABLE pages ADD COLUMN totally_new_export_key TEXT`
      const { unknown } = await deriveStorageKeyColumns(tx)
      expect(unknown).toContain('pages.totally_new_export_key')
      await expect(collectResetStorageKeys(tx, TENANT, { spaceIds: [], pageIds: [] }))
        .rejects.toThrow(UnclassifiableSchemaError)
      throw new Error('rollback') // sql.begin rolls back on throw
    }).catch((e: unknown) => {
      if (!(e instanceof Error) || e.message !== 'rollback') throw e
    })
    // the schema is unchanged after the rollback
    const [restored] = await admin<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'pages' AND column_name = 'totally_new_export_key'`
    expect(restored, 'column should not exist').toBeUndefined()
  })
})
