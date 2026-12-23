// Workspace sweeps delete stored data exports. Real Postgres, storage driver and purge drain. Checks that
// only tenant A's exports are purged, and that the purge intent is part of the sweep transaction: a
// failed step leaves rows and intent unchanged, and after a commit the outbox row survives until drained.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { LogicalStorageDriver } from '../storage/driver.js'
import { drainStoragePurgeOutbox } from '../storage/purge-outbox.js'
import { executeDatabaseSweep, ManifestMismatchError } from '../tenant-sweep/execute-database.js'
import { writeResetManifest } from '../tenant-sweep/write-manifest.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const storage = new LogicalStorageDriver()
const STAMP = Date.now().toString(36)
const A = 'tenant_texportsa'
const B = 'tenant_texportsb'
const keyA = `${A}/data-exports/texports-${STAMP}-a.zip`
const keyB = `${B}/data-exports/texports-${STAMP}-b.zip`

async function present(key: string): Promise<boolean> {
  try { await storage.headObject(key); return true } catch { return false }
}
async function seedExport(tenant: string, sub: string, key: string): Promise<void> {
  await storage.putObject(key, new Uint8Array([1, 7, 0, 4]), 'application/zip')
  await admin`INSERT INTO member_data_exports (tenant_id, member_sub, status, object_name, size_bytes, ready_at, expires_at)
    VALUES (${tenant}, ${sub}, 'ready', ${key}, 4, now(), now() + interval '7 days')`
}
const exportRows = (tenant: string) => admin<{ object_name: string }[]>`SELECT object_name FROM member_data_exports WHERE tenant_id = ${tenant}`
const queued = (tenant: string) => admin<{ s3_key: string; kind: string }[]>`SELECT s3_key, kind FROM storage_purge_outbox WHERE tenant_id = ${tenant}`

beforeAll(async () => {
  await storage.ensureBucket()
  for (const [id, slug] of [[A, 'texportsa'], [B, 'texportsb']] as const) {
    await admin`INSERT INTO tenants (id, slug, plan) VALUES (${id}, ${slug}, 'business') ON CONFLICT (slug) DO UPDATE SET plan = EXCLUDED.plan`
  }
}, 120_000)
afterAll(async () => {
  for (const t of [A, B]) {
    await admin`DELETE FROM storage_purge_outbox WHERE tenant_id = ${t}`.catch(() => {})
    await admin`DELETE FROM member_data_exports WHERE tenant_id = ${t}`.catch(() => {})
    await admin`DELETE FROM tenant_sweep_progress WHERE manifest_id IN (SELECT id FROM tenant_sweep_manifests WHERE tenant_id = ${t})`.catch(() => {})
    await admin`DELETE FROM tenant_sweep_manifests WHERE tenant_id = ${t}`.catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${t}`.catch(() => {})
  }
  for (const k of [keyA, keyB]) await storage.deleteObject(k).catch(() => {})
  await admin.end(); await pool.end()
}, 120_000)

describe('sweeping a workspace purges its stored data exports', () => {
  it('rolls back export rows and purge intent together on failure', async () => {
    await seedExport(A, 'person-1', keyA)
    const { manifestId, doomed } = await writeResetManifest(admin, A, [])
    // The sweep needs the progress row. Without it the step throws after the export purge ran.
    await admin`DELETE FROM tenant_sweep_progress WHERE manifest_id = ${manifestId}`
    await expect(executeDatabaseSweep(admin, manifestId, A, doomed)).rejects.toThrow(ManifestMismatchError)

    expect((await exportRows(A)).map((r) => r.object_name), 'the row is back: the delete rolled back').toEqual([keyA])
    expect(await queued(A), 'and no purge intent was left behind').toEqual([])
    expect(await present(keyA), 'the object was never touched').toBe(true)
    await admin`INSERT INTO tenant_sweep_progress (manifest_id) VALUES (${manifestId})` // restore it for the retry below
  })

  it("removing A queues and purges A's exports and leaves B's row, intent and object alone", async () => {
    await seedExport(B, 'person-2', keyB)
    const { manifestId, doomed } = await writeResetManifest(admin, A, [])
    await executeDatabaseSweep(admin, manifestId, A, doomed) // the retry after the rollback above

    expect(await exportRows(A), "A's rows are deleted").toEqual([])
    expect(await queued(A), "A's object is queued on the purge outbox, kind data_export").toEqual([{ s3_key: keyA, kind: 'data_export' }])
    expect((await exportRows(B)).map((r) => r.object_name), "B's row survives").toEqual([keyB])
    expect(await queued(B), 'nothing is queued for B').toEqual([])

    // After commit and before the drain, the object exists and the intent is stored.
    expect(await present(keyA), 'before any drain the object is still stored').toBe(true)

    await drainStoragePurgeOutbox(storage, { batch: 500 })
    expect(await present(keyA), "the drain removes A's export object (no grace for data_export)").toBe(false)
    expect(await present(keyB), "B's export object is untouched").toBe(true)
    expect(await queued(A), 'the resolved intent is gone').toEqual([])
  })
})
