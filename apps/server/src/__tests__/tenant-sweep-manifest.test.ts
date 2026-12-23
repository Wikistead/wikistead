// The manifest lists a removed workspace's file names, so only the admin connection may use these tables.
import { describe, it, expect, afterAll, afterEach } from 'vitest'
import postgres from 'postgres'

const admin = postgres(process.env.DATABASE_ADMIN_URL!) // superuser / BYPASSRLS, as the sweep uses
const appRole = postgres(process.env.DATABASE_URL!) // restricted runtime role (NOBYPASSRLS)

const probeIds: string[] = []
afterEach(async () => {
  if (probeIds.length === 0) return
  await admin`DELETE FROM tenant_sweep_progress WHERE manifest_id = ANY(${probeIds})`
  await admin`DELETE FROM tenant_sweep_manifests WHERE id = ANY(${probeIds})`
  probeIds.length = 0
})
afterAll(async () => { await admin.end(); await appRole.end() })

describe('tenant_sweep_manifests / tenant_sweep_progress (migration 135)', () => {
  it('denies the app role read and write on both tables', async () => {
    await expect(appRole`SELECT id FROM tenant_sweep_manifests LIMIT 1`).rejects.toThrow(/permission denied/i)
    await expect(appRole`INSERT INTO tenant_sweep_manifests (tenant_id, operation, fga_object_ids, storage_keys, search_document_ids)
      VALUES ('probe', 'reset', '{}', '{}', '{}')`).rejects.toThrow(/permission denied/i)
    await expect(appRole`SELECT manifest_id FROM tenant_sweep_progress LIMIT 1`).rejects.toThrow(/permission denied/i)
  })

  it('the admin connection can write and read a manifest and its progress row', async () => {
    const [m] = await admin<{ id: string }[]>`INSERT INTO tenant_sweep_manifests
      (tenant_id, operation, keep_space_ids, fga_object_ids, storage_keys, search_document_ids)
      VALUES ('probe-manifest', 'reset', ${['space:kept']}, ${['tenant:probe-manifest']}, ${[]}, ${[]}) RETURNING id`
    probeIds.push(m.id)
    const [p] = await admin<{ manifest_id: string; database_done: boolean }[]>`
      INSERT INTO tenant_sweep_progress (manifest_id) VALUES (${m.id}) RETURNING manifest_id, database_done`
    expect(p.manifest_id).toBe(m.id)
    expect(p.database_done).toBe(false) // every step starts unfinished

    const [read] = await admin<{ tenant_id: string; keep_space_ids: string[] }[]>`
      SELECT tenant_id, keep_space_ids FROM tenant_sweep_manifests WHERE id = ${m.id}`
    expect(read).toMatchObject({ tenant_id: 'probe-manifest', keep_space_ids: ['space:kept'] })
  })

  // migration 136: with the default NO ACTION, the FK would block deleting a manifest that still has a
  // progress row. The two share a lifecycle, so the delete cascades.
  it('deletes the progress row with its manifest (migration 136)', async () => {
    const [m] = await admin<{ id: string }[]>`INSERT INTO tenant_sweep_manifests
      (tenant_id, operation, fga_object_ids, storage_keys, search_document_ids)
      VALUES ('probe-manifest-cascade', 'reset', '{}', '{}', '{}') RETURNING id`
    await admin`INSERT INTO tenant_sweep_progress (manifest_id) VALUES (${m.id})`
    // delete the manifest first. With NO ACTION this would throw
    await admin`DELETE FROM tenant_sweep_manifests WHERE id = ${m.id}`
    const remaining = await admin`SELECT manifest_id FROM tenant_sweep_progress WHERE manifest_id = ${m.id}`
    expect(remaining, 'progress row should be deleted').toHaveLength(0)
  })

  it('rejects an operation value outside reset|remove (CHECK constraint)', async () => {
    await expect(admin`INSERT INTO tenant_sweep_manifests
      (tenant_id, operation, fga_object_ids, storage_keys, search_document_ids)
      VALUES ('probe-manifest-bad', 'destroy', '{}', '{}', '{}')`).rejects.toThrow(/check constraint/i)
  })

  // Confirms the failure above is about the role. A wrong table name would also throw.
  it('allows the admin connection the query the app role was denied', async () => {
    await expect(admin`SELECT id FROM tenant_sweep_manifests LIMIT 1`).resolves.toBeDefined()
  })

  // Check `pg_class` and `pg_policies` for forced RLS with no policies, as migration 135 intends.
  it('has RLS enabled and forced with no policies on both tables', async () => {
    const rows = await admin<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relname IN ('tenant_sweep_manifests', 'tenant_sweep_progress') ORDER BY relname`
    expect(rows).toHaveLength(2)
    for (const r of rows) {
      expect(r, `${r.relname} should have RLS enabled`).toMatchObject({ relrowsecurity: true })
      expect(r, `${r.relname} should have RLS forced`).toMatchObject({ relforcerowsecurity: true })
    }
    const policies = await admin<{ count: string }[]>`
      SELECT count(*)::text FROM pg_policies WHERE tablename IN ('tenant_sweep_manifests', 'tenant_sweep_progress')`
    expect(policies[0].count, 'no policies expected').toBe('0')
  })
})
