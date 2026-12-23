// A failed delete of an import archive queues its key in the purge outbox, both in rollback and in
// post-run cleanup. Also checks the database CHECK lists the same purge kinds as the code.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import postgres from 'postgres'
import { zipSync, strToU8 } from 'fflate'
import { pool } from '../db/pool.js'
import { fgaClient } from '@wikistead/authz'
import { LogicalStorageDriver } from '../storage/index.js'
import type { StorageDriver } from '../storage/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { enqueueImportJob, drainImportJobsInScope } from '../import/jobs.js'
import { STORAGE_PURGE_KINDS, drainStoragePurgeOutbox, enqueueStoragePurge } from '../storage/purge-outbox.js'
import { privateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const storage = new LogicalStorageDriver()
const failing = (): StorageDriver => {
  const d = Object.create(storage) as StorageDriver
  d.deleteObject = async () => { throw new Error('storage is down') }
  return d
}
const zip = () => zipSync({ 'a.md': strToU8('# a\n') })

let TENANT: string
let SPACE: string
let dispose: () => Promise<void>
const outboxFor = (key: string) => admin<{ kind: string; tenant_id: string; source: string }[]>`SELECT kind, tenant_id, source FROM storage_purge_outbox WHERE s3_key = ${key}`
const exists = async (key: string) => { try { await storage.headObject(key); return true } catch { return false } }
const keyOf = async (importId: string) => (await admin<{ archive_key: string | null }[]>`SELECT archive_key FROM imports WHERE id = ${importId}`)[0]?.archive_key

beforeAll(async () => {
  const t = await privateTenant(admin, 'imparchive')
  TENANT = t.id
  dispose = t.dispose
  await storage.ensureBucket()
  SPACE = (await admin<{ id: string }[]>`INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${TENANT}, 'purge target') RETURNING id`)[0]!.id
}, 120_000)
afterAll(async () => {
  await admin`DELETE FROM storage_purge_outbox WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM imports WHERE tenant_id = ${TENANT}`.catch(() => {})
  await dispose().catch(() => {})
  await admin.end(); await pool.end()
}, 120_000)
beforeEach(async () => {
  await admin`DELETE FROM storage_purge_outbox WHERE tenant_id = ${TENANT}`
  await admin`DELETE FROM imports WHERE tenant_id = ${TENANT}`
})

describe('purge kinds in code match the database constraint', () => {
  it('STORAGE_PURGE_KINDS equals the storage_purge_outbox_kind_check constraint', async () => {
    const [{ def }] = await admin<{ def: string }[]>`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'storage_purge_outbox_kind_check'`
    const inDb = [...def.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!).sort()
    expect(inDb.length, 'constraint parsed').toBeGreaterThanOrEqual(5)
    expect(inDb).toEqual([...STORAGE_PURGE_KINDS].sort())
  })
})

describe('rollback when the import row cannot be written', () => {
  const takeSlot = () => admin`INSERT INTO imports (id, tenant_id, space_id, executor_sub, archive_key, status, nodes_total) VALUES (gen_random_uuid()::text, ${TENANT}, ${SPACE}, 'dev-user', ${`imports/${TENANT}/holder`}, 'queued', 1)`

  it('a refused delete queues the key in the purge outbox', async () => {
    await takeSlot()
    const before = new Set((await admin<{ s3_key: string }[]>`SELECT s3_key FROM storage_purge_outbox WHERE tenant_id = ${TENANT}`).map((r) => r.s3_key))
    // Stores the object but refuses to delete it.
    const stage: StorageDriver = Object.assign(failing(), { putObject: storage.putObject.bind(storage) })
    await expect(enqueueImportJob({ storage: stage }, zip(), { tenantId: TENANT, spaceId: SPACE, userId: 'dev-user', nodesTotal: 1 })).rejects.toThrow()
    const rows = await admin<{ s3_key: string; kind: string; source: string; tenant_id: string }[]>`SELECT s3_key, kind, source, tenant_id FROM storage_purge_outbox WHERE tenant_id = ${TENANT}`
    const fresh = rows.filter((r) => !before.has(r.s3_key))
    expect(fresh, 'one key queued').toHaveLength(1)
    expect(fresh[0]).toMatchObject({ kind: 'import_archive', source: 'producer', tenant_id: TENANT })
    expect(fresh[0]!.s3_key.startsWith(`imports/${TENANT}/`)).toBe(true)
    expect(await exists(fresh[0]!.s3_key), 'object still exists').toBe(true)
    await storage.deleteObject(fresh[0]!.s3_key).catch(() => {})
  })

  it('with healthy storage the object is deleted and nothing queued', async () => {
    await takeSlot()
    await expect(enqueueImportJob({ storage }, zip(), { tenantId: TENANT, spaceId: SPACE, userId: 'dev-user', nodesTotal: 1 })).rejects.toThrow()
    expect((await admin`SELECT 1 FROM storage_purge_outbox WHERE tenant_id = ${TENANT}`).length).toBe(0)
  })
})

describe('cleanup after a run', () => {
  it('a failed run whose archive cannot be deleted queues the key', async () => {
    const key = `imports/${TENANT}/cleanup-${Date.now().toString(36)}`
    await storage.putObject(key, new Uint8Array([1, 2, 3]), 'application/zip') // not a zip, so the run fails and cleanup runs
    const id = (await admin<{ id: string }[]>`INSERT INTO imports (id, tenant_id, space_id, executor_sub, archive_key, status, nodes_total) VALUES (gen_random_uuid()::text, ${TENANT}, ${SPACE}, 'dev-user', ${key}, 'queued', 1) RETURNING id`)[0]!.id
    await drainImportJobsInScope({ fga: fgaClient, storage: failing(), driver: new LogicalSearchDriver() })
    const settled = (await admin<{ status: string }[]>`SELECT status FROM imports WHERE id = ${id}`)[0]!.status
    expect(settled, 'run failed').toBe('failed')
    expect(await keyOf(id), 'row no longer holds the key').toBeNull()
    const rows = await outboxFor(key)
    expect(rows, 'key queued').toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'import_archive', tenant_id: TENANT, source: 'producer' })
    expect(await exists(key)).toBe(true)
    await storage.deleteObject(key).catch(() => {})
  }, 60_000)

  it('with healthy storage a failed run deletes the object and queues nothing', async () => {
    const key = `imports/${TENANT}/cleanup-ok-${Date.now().toString(36)}`
    await storage.putObject(key, new Uint8Array([1, 2, 3]), 'application/zip')
    await admin`INSERT INTO imports (id, tenant_id, space_id, executor_sub, archive_key, status, nodes_total) VALUES (gen_random_uuid()::text, ${TENANT}, ${SPACE}, 'dev-user', ${key}, 'queued', 1)`
    await drainImportJobsInScope({ fga: fgaClient, storage, driver: new LogicalSearchDriver() })
    expect(await exists(key)).toBe(false)
    expect(await outboxFor(key)).toHaveLength(0)
  }, 60_000)
})

describe('purge drain', () => {
  it('a queued import_archive row past its grace is deleted from storage and from the outbox', async () => {
    const key = `imports/${TENANT}/queued-${Date.now().toString(36)}`
    await storage.putObject(key, new Uint8Array([9]), 'application/zip')
    await admin`INSERT INTO storage_purge_outbox (tenant_id, kind, s3_key, source, created_at) VALUES (${TENANT}, 'import_archive', ${key}, 'producer', now() - interval '15 days')`
    await drainStoragePurgeOutbox(storage)
    expect(await exists(key)).toBe(false)
    expect(await outboxFor(key)).toHaveLength(0)
  })

  it('but not before the grace', async () => {
    const key = `imports/${TENANT}/young-${Date.now().toString(36)}`
    await storage.putObject(key, new Uint8Array([9]), 'application/zip')
    await admin`INSERT INTO storage_purge_outbox (tenant_id, kind, s3_key, source) VALUES (${TENANT}, 'import_archive', ${key}, 'producer')`
    await drainStoragePurgeOutbox(storage)
    expect(await exists(key), 'still within grace').toBe(true)
    await storage.deleteObject(key).catch(() => {})
  })
})

describe('keys still named by an import row', () => {
  it('are not queued, since a run is about to read them', async () => {
    const key = `imports/${TENANT}/still-named-${Date.now().toString(36)}`
    await admin`INSERT INTO imports (id, tenant_id, space_id, executor_sub, archive_key, status, nodes_total) VALUES (gen_random_uuid()::text, ${TENANT}, ${SPACE}, 'dev-user', ${key}, 'awaiting_upload', 1)`
    await enqueueStoragePurge(pool, { tenantId: TENANT, kind: 'import_archive', s3Key: key })
    expect(await outboxFor(key)).toHaveLength(0)
    await admin`DELETE FROM imports WHERE archive_key = ${key}`
    await enqueueStoragePurge(pool, { tenantId: TENANT, kind: 'import_archive', s3Key: key })
    expect(await outboxFor(key), 'queued once unreferenced').toHaveLength(1)
  })
})
