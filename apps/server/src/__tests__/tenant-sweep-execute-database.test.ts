import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'
import { executeDatabaseSweep, UnclassifiableSchemaError, ManifestMismatchError } from '../tenant-sweep/execute-database.js'
import { writeResetManifest } from '../tenant-sweep/write-manifest.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_tsweeped'

const kept = { space: 'space_tsweeped_kept', page: 'page_tsweeped_kept' }
const doomed = { space: 'space_tsweeped_doomed', page: 'page_tsweeped_doomed' }

async function seed(): Promise<void> {
  await admin`INSERT INTO tenants (id, slug, plan) VALUES (${TENANT}, 'tsweeped', 'business')
    ON CONFLICT (slug) DO UPDATE SET plan = EXCLUDED.plan`
  for (const s of [kept, doomed]) {
    await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${s.space}, ${TENANT}, ${s.space}) ON CONFLICT (id) DO NOTHING`
    await admin`INSERT INTO pages (id, tenant_id, space_id, title, ydoc) VALUES (${s.page}, ${TENANT}, ${s.space}, ${s.page}, ${Buffer.from([])}) ON CONFLICT (id) DO NOTHING`
    await admin`INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, size_bytes, s3_key, status)
      VALUES (${s.page + '_att'}, ${TENANT}, ${s.page}, 'f.png', 'image/png', 10, ${s.space + '/att-key'}, 'confirmed') ON CONFLICT (id) DO NOTHING`
    await admin`INSERT INTO space_settings (space_id, tenant_id, icon_image_key) VALUES (${s.space}, ${TENANT}, ${s.space + '/icon-key'})
      ON CONFLICT (space_id) DO UPDATE SET icon_image_key = EXCLUDED.icon_image_key`
    // space-level share link
    await admin`INSERT INTO share_links (id, tenant_id, resource_type, resource_id, capability, created_by)
      VALUES (${s.space + '_spacelink'}, ${TENANT}, 'space', ${s.space}, 'view', 'user:dev-user') ON CONFLICT (id) DO NOTHING`
    // page-level share link, swept for every page
    await admin`INSERT INTO share_links (id, tenant_id, resource_type, resource_id, capability, created_by)
      VALUES (${s.page + '_pagelink'}, ${TENANT}, 'page', ${s.page}, 'view', 'user:dev-user') ON CONFLICT (id) DO NOTHING`
    await admin`INSERT INTO feed_events (id, tenant_id, event_type, page_id, space_id, actor)
      VALUES (${s.page + '_feed'}, ${TENANT}, 'page.created', ${s.page}, ${s.space}, 'user:dev-user') ON CONFLICT (id) DO NOTHING`
  }
  // a tenant-tier grant, which must survive
  await admin`INSERT INTO roles (id, tenant_id, name, capabilities) VALUES ('role_tsweeped', ${TENANT}, 'role_tsweeped', ${[]})
    ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO role_assignments (id, tenant_id, role_id, resource_type, resource_id, principal)
    VALUES ('ra_tsweeped_tenant', ${TENANT}, 'role_tsweeped', 'tenant', ${TENANT}, 'user:dev-user') ON CONFLICT (id) DO NOTHING`
  // a space-tier grant on the doomed space, which must be swept
  await admin`INSERT INTO role_assignments (id, tenant_id, role_id, resource_type, resource_id, principal)
    VALUES ('ra_tsweeped_doomedspace', ${TENANT}, 'role_tsweeped', 'space', ${doomed.space}, 'user:dev-user') ON CONFLICT (id) DO NOTHING`
  // an API key confined to the doomed space, and space_ids stays as is
  await admin`INSERT INTO api_keys (id, tenant_id, owner_user_id, name, key_prefix, key_hash, space_ids)
    VALUES ('key_tsweeped', ${TENANT}, 'dev-user', 'k', 'kb_tsweeped', 'hash', ${[doomed.space]}) ON CONFLICT (id) DO NOTHING`
  // a template sourced from the doomed page, which survives (it is a snapshot)
  await admin`INSERT INTO templates (id, tenant_id, name, body_md, source_page_id, scope, space_id, created_by)
    VALUES ('tpl_tsweeped', ${TENANT}, 'tpl', '# frozen', ${doomed.page}, 'space', ${doomed.space}, 'user:dev-user') ON CONFLICT (id) DO NOTHING`
  // a 'subtree' watch on the doomed page, where resource_id is a page id
  await admin`INSERT INTO watches (id, tenant_id, member_sub, resource_type, resource_id)
    VALUES ('w_tsweeped_subtree', ${TENANT}, 'dev-user', 'subtree', ${doomed.page}) ON CONFLICT (id) DO NOTHING`
  // an import in the kept space, reachable only by parent_page_id
  await admin`INSERT INTO imports (id, tenant_id, space_id, executor_sub, parent_page_id, archive_key, status)
    VALUES ('import_tsweeped_kept', ${TENANT}, ${kept.space}, 'user:dev-user', ${kept.page}, ${kept.space + '/archive-key'}, 'queued')
    ON CONFLICT (id) DO NOTHING`
}

afterAll(async () => {
  for (const tbl of ['templates', 'api_keys', 'role_assignments', 'roles', 'watches', 'imports', 'feed_events', 'share_links', 'attachments', 'space_settings', 'pages', 'spaces']) {
    await admin.unsafe(`DELETE FROM ${tbl} WHERE tenant_id = '${TENANT}'`).catch(() => {})
  }
  await admin`DELETE FROM tenant_sweep_progress WHERE manifest_id IN (SELECT id FROM tenant_sweep_manifests WHERE tenant_id = ${TENANT})`.catch(() => {})
  await admin`DELETE FROM tenant_sweep_manifests WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${TENANT}`.catch(() => {})
  await admin.end()
})

describe('executeDatabaseSweep', () => {
  it('sweeps the doomed space and kept pages, leaving the survivors', async () => {
    await seed()
    const { manifestId, doomed: doomedIds } = await writeResetManifest(admin, TENANT, [kept.space])

    // The kept-space import's archive_key is in the manifest, found through parent_page_id.
    const [manifest] = await admin<{ storage_keys: string[] }[]>`SELECT storage_keys FROM tenant_sweep_manifests WHERE id = ${manifestId}`
    expect(manifest.storage_keys, "kept-space import's archive_key missing from the manifest").toContain(kept.space + '/archive-key')

    await executeDatabaseSweep(admin, manifestId, TENANT, doomedIds)

    // --- gone ---
    const remainingPages = await admin<{ id: string }[]>`SELECT id FROM pages WHERE tenant_id = ${TENANT}`
    expect(remainingPages, 'all pages should be swept').toEqual([])
    const remainingSpaces = await admin<{ id: string }[]>`SELECT id FROM spaces WHERE tenant_id = ${TENANT}`
    expect(remainingSpaces.map((r) => r.id)).toEqual([kept.space])
    const remainingAttachments = await admin<{ id: string }[]>`SELECT id FROM attachments WHERE tenant_id = ${TENANT}`
    expect(remainingAttachments, 'attachments should be swept').toEqual([])
    const remainingPageLinks = await admin<{ id: string }[]>`SELECT id FROM share_links WHERE tenant_id = ${TENANT} AND resource_type = 'page'`
    expect(remainingPageLinks, 'page share links should be swept').toEqual([])
    const doomedSpaceLink = await admin<{ id: string }[]>`SELECT id FROM share_links WHERE id = ${doomed.space + '_spacelink'}`
    expect(doomedSpaceLink, "doomed space's share link should be swept").toEqual([])
    const doomedSpaceGrant = await admin<{ id: string }[]>`SELECT id FROM role_assignments WHERE id = 'ra_tsweeped_doomedspace'`
    expect(doomedSpaceGrant, 'doomed space grant should be swept').toEqual([])
    const doomedSettings = await admin<{ space_id: string }[]>`SELECT space_id FROM space_settings WHERE space_id = ${doomed.space}`
    expect(doomedSettings, "doomed space settings should be swept").toEqual([])
    const remainingFeedEvents = await admin<{ id: string }[]>`SELECT id FROM feed_events WHERE tenant_id = ${TENANT}`
    expect(remainingFeedEvents, 'feed_events should be swept').toEqual([])
    const subtreeWatch = await admin<{ id: string }[]>`SELECT id FROM watches WHERE id = 'w_tsweeped_subtree'`
    expect(subtreeWatch, "subtree watch should be swept").toEqual([])
    const keptImport = await admin<{ id: string }[]>`SELECT id FROM imports WHERE id = 'import_tsweeped_kept'`
    expect(keptImport, "kept-space import should be swept").toEqual([])

    // --- survives ---
    const keptSpaceLink = await admin<{ id: string }[]>`SELECT id FROM share_links WHERE id = ${kept.space + '_spacelink'}`
    expect(keptSpaceLink, "kept space's share link should survive").toHaveLength(1)
    const tenantGrant = await admin<{ id: string }[]>`SELECT id FROM role_assignments WHERE id = 'ra_tsweeped_tenant'`
    expect(tenantGrant, 'tenant grant should survive').toHaveLength(1)
    const [key] = await admin<{ space_ids: string[] }[]>`SELECT space_ids FROM api_keys WHERE id = 'key_tsweeped'`
    expect(key.space_ids, 'api_keys.space_ids should be unchanged').toEqual([doomed.space])
    const [template] = await admin<{ source_page_id: string; space_id: string; body_md: string }[]>`
      SELECT source_page_id, space_id, body_md FROM templates WHERE id = 'tpl_tsweeped'`
    expect(template, 'template should survive')
      .toEqual({ source_page_id: doomed.page, space_id: doomed.space, body_md: '# frozen' })
    const [spaceRow] = await admin<{ name: string }[]>`SELECT name FROM spaces WHERE id = ${kept.space}`
    expect(spaceRow, 'kept space row should survive').toBeDefined()
    const [keptSettings] = await admin<{ icon_image_key: string }[]>`SELECT icon_image_key FROM space_settings WHERE space_id = ${kept.space}`
    expect(keptSettings, "kept space settings should survive").toEqual({ icon_image_key: kept.space + '/icon-key' })

    const [progress] = await admin<{ database_done: boolean }[]>`SELECT database_done FROM tenant_sweep_progress WHERE manifest_id = ${manifestId}`
    expect(progress.database_done).toBe(true)
  })

  // Shows that the id match matters: filtering only by `resource_type IN ('space', 'page')` would also
  // delete the kept space's share link. Runs against the fixture alone.
  it('example shows filtering by resource_type alone would delete the kept space\'s share link', async () => {
    await seed()
    const typeOnlyMatch = await admin<{ id: string }[]>`
      SELECT id FROM share_links WHERE tenant_id = ${TENANT} AND resource_type IN ('space', 'page')`
    expect(typeOnlyMatch.map((r) => r.id), 'the exact defect the pre-review guidance would have produced').toContain(kept.space + '_spacelink')
  })

  // Shows that only the non-cascading DELETE loop removes the imports, feed_events and subtree watch.
  it('without the non-cascading loop, imports, feed_events and watches remain', async () => {
    await seed()
    const { manifestId, doomed: doomedIds } = await writeResetManifest(admin, TENANT, [kept.space])
    // Run only the pages/spaces deletes, directly against the fixture.
    await admin.begin(async (tx) => {
      await tx`DELETE FROM pages WHERE tenant_id = ${TENANT} AND id = ANY(${[...doomedIds.pageIds]})`
      await tx`DELETE FROM spaces WHERE tenant_id = ${TENANT} AND id = ANY(${[...doomedIds.spaceIds]})`
    })
    const survivingImport = await admin<{ id: string }[]>`SELECT id FROM imports WHERE id = 'import_tsweeped_kept'`
    const survivingWatch = await admin<{ id: string }[]>`SELECT id FROM watches WHERE id = 'w_tsweeped_subtree'`
    const survivingFeed = await admin<{ id: string }[]>`SELECT id FROM feed_events WHERE tenant_id = ${TENANT}`
    expect(survivingImport, 'import should remain').toHaveLength(1)
    expect(survivingWatch, 'subtree watch should remain').toHaveLength(1)
    expect(survivingFeed.length, 'feed_events should remain').toBeGreaterThan(0)
    // finish the sweep so afterAll can clean up
    await executeDatabaseSweep(admin, manifestId, TENANT, doomedIds).catch(() => {}) // best-effort, rows may already be gone
  })

  it('refuses a manifest for a different tenant before deleting anything', async () => {
    await seed()
    const { manifestId, doomed: doomedIds } = await writeResetManifest(admin, TENANT, [kept.space])
    await expect(executeDatabaseSweep(admin, manifestId, 'tenant_some_other_tenant', doomedIds)).rejects.toThrow(ManifestMismatchError)
    // nothing was touched
    const stillThere = await admin<{ id: string }[]>`SELECT id FROM pages WHERE tenant_id = ${TENANT}`
    expect(stillThere.length).toBeGreaterThan(0)
    await executeDatabaseSweep(admin, manifestId, TENANT, doomedIds) // finish it for afterAll
  })

  it('refuses an unknown manifest id (ManifestMismatchError)', async () => {
    await expect(executeDatabaseSweep(admin, 'not-a-real-manifest-id', TENANT, { spaceIds: [], pageIds: [] })).rejects.toThrow(ManifestMismatchError)
  })

  // UnclassifiableSchemaError cannot be thrown against the current schema. Its input is covered in
  // tenant-sweep-derive.test.ts.
  it('UnclassifiableSchemaError is a real Error subclass carrying its reasons', () => {
    const err = new UnclassifiableSchemaError(['x.y: reason'])
    expect(err).toBeInstanceOf(Error)
    expect(err.reasons).toEqual(['x.y: reason'])
    expect(err.message).toContain('x.y: reason')
  })
})
