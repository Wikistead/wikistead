// computeDoomedIds turns a keep-list into the DoomedIds the collectors use. Integration test (real
// Postgres): two spaces (one kept), each with a page, plus a trashed page in the kept space.
import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'
import { computeDoomedIds } from '../tenant-sweep/doomed-ids.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_tsweepdi'

afterAll(async () => {
  for (const tbl of ['pages', 'spaces']) await admin.unsafe(`DELETE FROM ${tbl} WHERE tenant_id = '${TENANT}'`).catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${TENANT}`.catch(() => {})
  await admin.end()
})

describe('computeDoomedIds', () => {
  it('excludes the kept space but includes all its pages, even trashed ones', async () => {
    await admin`INSERT INTO tenants (id, slug, plan) VALUES (${TENANT}, 'tsweepdi', 'business')
      ON CONFLICT (slug) DO UPDATE SET plan = EXCLUDED.plan`
    const kept = 'space_tsweepdi_kept'
    const doomed = 'space_tsweepdi_doomed'
    for (const s of [kept, doomed]) {
      await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${s}, ${TENANT}, ${s}) ON CONFLICT (id) DO NOTHING`
      await admin`INSERT INTO pages (id, tenant_id, space_id, title, ydoc) VALUES (${s + '_page'}, ${TENANT}, ${s}, ${s}, ${Buffer.from([])}) ON CONFLICT (id) DO NOTHING`
    }
    // a trashed page in the kept space must still be in pageIds
    await admin`INSERT INTO pages (id, tenant_id, space_id, title, ydoc, deleted_at)
      VALUES (${kept + '_trashed'}, ${TENANT}, ${kept}, 'trashed', ${Buffer.from([])}, now())
      ON CONFLICT (id) DO NOTHING`

    const result = await computeDoomedIds(admin, TENANT, [kept])
    expect(result.spaceIds).toEqual([doomed])
    expect([...result.pageIds].sort()).toEqual([kept + '_page', kept + '_trashed', doomed + '_page'].sort())
  })

  it('an empty keep-list dooms every space (a full reset)', async () => {
    const result = await computeDoomedIds(admin, TENANT, [])
    expect([...result.spaceIds].sort()).toEqual(['space_tsweepdi_doomed', 'space_tsweepdi_kept'])
  })

  // Confirms the keep-list changes the result.
  it('includes the kept space when there is no keep-list', async () => {
    const withKeepList = await computeDoomedIds(admin, TENANT, ['space_tsweepdi_kept'])
    const withoutKeepList = await computeDoomedIds(admin, TENANT, [])
    expect(withKeepList.spaceIds).not.toContain('space_tsweepdi_kept')
    expect(withoutKeepList.spaceIds).toContain('space_tsweepdi_kept')
  })
})
