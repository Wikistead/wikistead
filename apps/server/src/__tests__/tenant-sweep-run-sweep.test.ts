// runResetSweep runs the four store steps. Integration test (Postgres, FGA, Meilisearch, object storage).
import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'
import { fgaClient, writeTuples, readObjectTuples, deleteObjectTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { runResetSweep } from '../tenant-sweep/run-sweep.js'
import { writeResetManifest } from '../tenant-sweep/write-manifest.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const search = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const TENANT = 'tenant_tsweeprs'
const doomedSpace = 'space_tsweeprs_doomed'
const doomedPage = 'page_tsweeprs_doomed'

async function seed(): Promise<void> {
  await admin`INSERT INTO tenants (id, slug, plan) VALUES (${TENANT}, 'tsweeprs', 'business')
    ON CONFLICT (slug) DO UPDATE SET plan = EXCLUDED.plan`
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${doomedSpace}, ${TENANT}, ${doomedSpace}) ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title, ydoc) VALUES (${doomedPage}, ${TENANT}, ${doomedSpace}, 'tsweeprs-title', ${Buffer.from([])}) ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, size_bytes, s3_key, status)
    VALUES ('att_tsweeprs', ${TENANT}, ${doomedPage}, 'f.png', 'image/png', 10, 'tsweeprs/att-key', 'confirmed') ON CONFLICT (id) DO NOTHING`
  await writeTuples(fgaClient, [{ user: 'user:dev-user', relation: 'manager', object: `space:${doomedSpace}` }])
  await search.upsertDoc({
    id: doomedPage, tenantId: TENANT, spaceId: doomedSpace, title: 'tsweeprs-title',
    body: '', viewerUsers: ['user:dev-user'], viewerGroups: [], isPublic: false, updatedAt: Date.now(),
  })
  await storage.putObject('tsweeprs/manual-key', new TextEncoder().encode('bytes'), 'text/plain')
}

afterAll(async () => {
  for (const tbl of ['attachments', 'pages', 'spaces']) await admin.unsafe(`DELETE FROM ${tbl} WHERE tenant_id = '${TENANT}'`).catch(() => {})
  await admin`DELETE FROM tenant_sweep_progress WHERE manifest_id IN (SELECT id FROM tenant_sweep_manifests WHERE tenant_id = ${TENANT})`.catch(() => {})
  await admin`DELETE FROM tenant_sweep_manifests WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${TENANT}`.catch(() => {})
  await deleteObjectTuples(fgaClient, `space:${doomedSpace}`).catch(() => {})
  await storage.deleteObject('tsweeprs/manual-key').catch(() => {})
  await admin.end()
})

describe('runResetSweep', () => {
  it('runs all four steps and keeps the manifest', async () => {
    await seed()
    const { manifestId, doomed } = await writeResetManifest(admin, TENANT, [])

    await runResetSweep(admin, { fga: fgaClient, search, storage }, manifestId, TENANT, doomed)

    const [progress] = await admin<{ database_done: boolean; fga_done: boolean; search_done: boolean; storage_done: boolean; sessions_done: boolean }[]>`
      SELECT database_done, fga_done, search_done, storage_done, sessions_done FROM tenant_sweep_progress WHERE manifest_id = ${manifestId}`
    expect(progress).toMatchObject({ database_done: true, fga_done: true, search_done: true, storage_done: true, sessions_done: false })

    const [manifestStillThere] = await admin<{ id: string }[]>`SELECT id FROM tenant_sweep_manifests WHERE id = ${manifestId}`
    expect(manifestStillThere, 'manifest should remain (editor sessions are not swept yet)').toBeDefined()

    const remainingPage = await admin<{ id: string }[]>`SELECT id FROM pages WHERE id = ${doomedPage}`
    expect(remainingPage).toEqual([])
  })

  it('skips a step already marked done, even when its target would otherwise still be swept', async () => {
    await seed()
    const { manifestId } = await writeResetManifest(admin, TENANT, [])
    // mark the database step done without running it. The orchestrator must trust the flag
    await admin`UPDATE tenant_sweep_progress SET database_done = true WHERE manifest_id = ${manifestId}`

    await runResetSweep(admin, { fga: fgaClient, search, storage }, manifestId, TENANT, { spaceIds: [doomedSpace], pageIds: [doomedPage] })

    // the database step was skipped, so the page survives
    const stillThere = await admin<{ id: string }[]>`SELECT id FROM pages WHERE id = ${doomedPage}`
    expect(stillThere, 'database step should be skipped').toHaveLength(1)

    // the other three steps ran
    const [progress] = await admin<{ fga_done: boolean; search_done: boolean; storage_done: boolean }[]>`
      SELECT fga_done, search_done, storage_done FROM tenant_sweep_progress WHERE manifest_id = ${manifestId}`
    expect(progress).toEqual({ fga_done: true, search_done: true, storage_done: true })
    expect(await readObjectTuples(fgaClient, `space:${doomedSpace}`)).toEqual([])
  })
})
