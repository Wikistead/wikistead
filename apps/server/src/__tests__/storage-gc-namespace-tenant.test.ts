// A promoted tenant's live attachments are in `ns_<tenant>.attachments`, while the frozen public copy may
// hold the same `s3_key`, and a public-only scan would delete a live object.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import type { StorageDriver } from '../storage/index.js'
import { runStorageGc } from '../scripts/storage-gc.js'
import { createPage } from '../routes/pages.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { namespaceSchema, promoteTenantToNamespace } from '../db/namespace.js'
import type { Tenant } from '@wikistead/types'

function fakeStorage() {
  const objs = new Map<string, Uint8Array>()
  const drv = {
    objs,
    async putObject(k: string, b: Uint8Array) { objs.set(k, b) },
    async deleteObject(k: string) { objs.delete(k) },
    async listObjects(prefix: string) { return [...objs.keys()].filter((k) => k.startsWith(prefix)) },
  }
  return drv as unknown as StorageDriver & { objs: Map<string, Uint8Array> }
}

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical', seatQuantity: null }) as Tenant
const tag = Date.now().toString(36)

let db: TenantDb, spaceId: string, pageId: string

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `gc-att-sp-${tag}` })).id
  pageId = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'gc-att-page' })).id
}, 30_000)

afterAll(async () => {
  await admin`DELETE FROM attachments WHERE page_id = ${pageId}`.catch(() => {})
  await deleteObjectTuples(fgaClient, `page:${pageId}`).catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${pageId}`.catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await admin.end()
  await pool.end()
}, 30_000)

describe('runStorageGc (logical-tenant sweep)', () => {
  it('removes a stale pending row past 1h and queues its object', async () => {
    const storage = fakeStorage()
    const key = `${TENANT}/pages/${pageId}/stale-${tag}`
    await storage.putObject(key, new Uint8Array([1]), 'application/octet-stream')
    storage.deleteObject = async () => { throw new Error('storage down') }
    const [row] = await admin<[{ id: string }]>`
      INSERT INTO attachments (tenant_id, page_id, filename, content_type, s3_key, status, created_at)
      VALUES (${TENANT}, ${pageId}, 'stale.bin', 'application/octet-stream', ${key}, 'pending', now() - INTERVAL '2 hours')
      RETURNING id
    `
    try {
      await runStorageGc()
      const [after] = await admin`SELECT 1 FROM attachments WHERE id = ${row.id}`
      expect(after).toBeUndefined()
      const queued = await admin`SELECT 1 FROM storage_purge_outbox WHERE s3_key = ${key}`
      expect(queued, 'the object is not forgotten').toHaveLength(1)
    } finally {
      await admin`DELETE FROM attachments WHERE id = ${row.id}`.catch(() => {})
      await admin`DELETE FROM storage_purge_outbox WHERE s3_key = ${key}`.catch(() => {})
    }
  }, 15_000)

  it('keeps the row and fails the run when the object cannot be queued', async () => {
    const key = `${TENANT}/pages/${pageId}/unqueued-${tag}`
    const [row] = await admin<[{ id: string }]>`
      INSERT INTO attachments (tenant_id, page_id, filename, content_type, s3_key, status, created_at)
      VALUES (${TENANT}, ${pageId}, 'unqueued.bin', 'application/octet-stream', ${key}, 'pending', now() - INTERVAL '2 hours')
      RETURNING id
    `
    const before = process.exitCode
    await admin`CREATE FUNCTION gc_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`
    await admin.unsafe(`CREATE TRIGGER gc_test_refuse BEFORE INSERT ON storage_purge_outbox FOR EACH ROW WHEN (NEW.s3_key = '${key}') EXECUTE FUNCTION gc_test_refuse()`)
    try {
      await runStorageGc()
      expect(process.exitCode).toBe(1)
      const [after] = await admin`SELECT 1 FROM attachments WHERE id = ${row.id}`
      expect(after, 'kept for the next run').toBeTruthy()
    } finally {
      process.exitCode = before
      await admin`DROP TRIGGER gc_test_refuse ON storage_purge_outbox`
      await admin`DROP FUNCTION gc_test_refuse()`
      await admin`DELETE FROM attachments WHERE id = ${row.id}`
    }
  }, 15_000)

  it('leaves a fresh pending row and a confirmed row untouched', async () => {
    const storage = fakeStorage()
    const freshKey = `${TENANT}/pages/${pageId}/fresh-${tag}`
    const liveKey = `${TENANT}/pages/${pageId}/live-${tag}`
    await storage.putObject(freshKey, new Uint8Array([1]), 'application/octet-stream')
    await storage.putObject(liveKey, new Uint8Array([2]), 'application/octet-stream')
    const [fresh] = await admin<[{ id: string }]>`
      INSERT INTO attachments (tenant_id, page_id, filename, content_type, s3_key, status)
      VALUES (${TENANT}, ${pageId}, 'fresh.bin', 'application/octet-stream', ${freshKey}, 'pending')
      RETURNING id
    `
    const [live] = await admin<[{ id: string }]>`
      INSERT INTO attachments (tenant_id, page_id, filename, content_type, s3_key, status, confirmed_at)
      VALUES (${TENANT}, ${pageId}, 'live.bin', 'application/octet-stream', ${liveKey}, 'confirmed', now())
      RETURNING id
    `
    try {
      await runStorageGc()
      expect(storage.objs.has(freshKey)).toBe(true)
      expect(storage.objs.has(liveKey)).toBe(true)
      const [freshAfter] = await admin`SELECT 1 FROM attachments WHERE id = ${fresh.id}`
      const [liveAfter] = await admin`SELECT 1 FROM attachments WHERE id = ${live.id}`
      expect(freshAfter).toBeTruthy()
      expect(liveAfter).toBeTruthy()
    } finally {
      await admin`DELETE FROM attachments WHERE id IN (${fresh.id}, ${live.id})`.catch(() => {})
    }
  }, 15_000)

  // Legacy soft-deleted rows: the collector removes the row and queues the object for purge. It does
  // not delete the object itself.
  it('removes a legacy soft-deleted row, queuing its object rather than deleting it', async () => {
    const storage = fakeStorage()
    const key = `${TENANT}/pages/${pageId}/deleted-${tag}`
    await storage.putObject(key, new Uint8Array([1]), 'application/octet-stream')
    const [row] = await admin<[{ id: string }]>`
      INSERT INTO attachments (tenant_id, page_id, filename, content_type, s3_key, status, confirmed_at)
      VALUES (${TENANT}, ${pageId}, 'deleted.bin', 'application/octet-stream', ${key}, 'deleted', now())
      RETURNING id
    `
    try {
      await runStorageGc()
      expect(storage.objs.has(key), 'the object is left for the purge outbox').toBe(true)
      const [after] = await admin`SELECT 1 FROM attachments WHERE id = ${row.id}`
      expect(after).toBeUndefined()
      const queued = await admin<{ kind: string; tenant_id: string }[]>`SELECT kind, tenant_id FROM storage_purge_outbox WHERE s3_key = ${key}`
      expect(queued).toEqual([{ kind: 'attachment', tenant_id: TENANT }])
    } finally {
      await admin`DELETE FROM storage_purge_outbox WHERE s3_key = ${key}`.catch(() => {})
      await admin`DELETE FROM attachments WHERE id = ${row.id}`.catch(() => {})
    }
  }, 15_000)
})

// A stale 'pending' row in the frozen `public.attachments` copy shares its s3_key with the tenant's
// live, confirmed row in `ns_<tenant>`.
describe('runStorageGc + namespace isolation', () => {
  const nsTenantId = `nstest_gc_att_${tag}`
  const schema = namespaceSchema(nsTenantId)
  const nsTenant = { id: nsTenantId, slug: nsTenantId, plan: 'free', isolation: 'logical' as const, seatQuantity: null }
  const nsSpaceId = `ns-gc-att-space-${tag}`
  const nsPageId = `ns-gc-att-page-${tag}`
  const sharedKey = `${nsTenantId}/pages/${nsPageId}/shared-${tag}`

  beforeAll(async () => {
    await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${nsTenantId}, ${nsTenantId}, 'free', 'logical') ON CONFLICT (id) DO NOTHING`
    // Raw inserts so the attachments FK is satisfied. Only the GC's database path is under test.
    await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${nsSpaceId}, ${nsTenantId}, 'ns-gc-att space')`
    await admin`INSERT INTO pages (id, tenant_id, space_id, title) VALUES (${nsPageId}, ${nsTenantId}, ${nsSpaceId}, 'ns-gc-att page')`

    // Presigned but not confirmed at promotion time. Promotion copies this row into the new schema.
    await admin`
      INSERT INTO attachments (tenant_id, page_id, filename, content_type, s3_key, status, created_at)
      VALUES (${nsTenantId}, ${nsPageId}, 'shared.bin', 'application/octet-stream', ${sharedKey}, 'pending', now() - INTERVAL '2 hours')
    `

    await promoteTenantToNamespace(nsTenant, admin) // copies rows into ns_<tenant> and switches isolation

    // After promotion the client confirms the upload, which only updates the ns_<tenant> copy.
    await admin.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      await tx`SELECT set_config('app.tenant_id', ${nsTenantId}, true)`
      await tx.unsafe(`UPDATE attachments SET status = 'confirmed', confirmed_at = now() WHERE s3_key = $1`, [sharedKey])
    })
  }, 30_000)

  afterAll(async () => {
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
    await admin`DELETE FROM attachments WHERE tenant_id = ${nsTenantId}`.catch(() => {})
    await admin`DELETE FROM pages WHERE tenant_id = ${nsTenantId}`.catch(() => {})
    await admin`DELETE FROM spaces WHERE tenant_id = ${nsTenantId}`.catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${nsTenantId}`.catch(() => {})
  }, 30_000)

  it('never deletes the S3 object shared with a namespace tenant\'s live confirmed attachment', async () => {
    const storage = fakeStorage()
    await storage.putObject(sharedKey, new Uint8Array([9]), 'application/octet-stream')

    await runStorageGc()

    // A public-only GC would delete this object: the stale public 'pending' row is over an hour old.
    expect(storage.objs.has(sharedKey)).toBe(true)
    expect(await admin`SELECT 1 FROM storage_purge_outbox WHERE s3_key = ${sharedKey}`, 'nor queued').toHaveLength(0)

    // The tenant's confirmed row must survive.
    const [ownRow] = await admin.unsafe(`SELECT 1 FROM ${schema}.attachments WHERE s3_key = $1`, [sharedKey])
    expect(ownRow).toBeTruthy()
  }, 15_000)

  it('leaves the frozen public copy\'s row alone', async () => {
    // The public scan skips namespace tenants' rows by tenant_id. The frozen copy is kept for rollback.
    const [publicRow] = await admin`SELECT 1 FROM public.attachments WHERE s3_key = ${sharedKey} AND tenant_id = ${nsTenantId}`
    expect(publicRow).toBeTruthy()
  })

  // The tests above only cover the public-side exclusion. These insert rows directly into
  // `ns_<tenant>.attachments`, so they fail if the per-tenant loop does not run.
  it('reclaims a stale pending row only in ns_<tenant>.attachments, and queues its object', async () => {
    const ownKey = `${nsTenantId}/pages/${nsPageId}/own-stale-${tag}`
    await admin.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      await tx`SELECT set_config('app.tenant_id', ${nsTenantId}, true)`
      await tx.unsafe(
        `INSERT INTO attachments (tenant_id, page_id, filename, content_type, s3_key, status, created_at)
         VALUES ($1, $2, 'own-stale.bin', 'application/octet-stream', $3, 'pending', now() - INTERVAL '2 hours')`,
        [nsTenantId, nsPageId, ownKey],
      )
    })

    await runStorageGc()

    expect(await admin`SELECT 1 FROM storage_purge_outbox WHERE s3_key = ${ownKey}`).toHaveLength(1)
    const [row] = await admin.unsafe(`SELECT 1 FROM ${schema}.attachments WHERE s3_key = $1`, [ownKey])
    expect(row).toBeUndefined()
  }, 15_000)

  it('removes a soft-deleted row only in ns_<tenant>.attachments, queuing its object', async () => {
    const ownKey = `${nsTenantId}/pages/${nsPageId}/own-deleted-${tag}`
    const storage = fakeStorage()
    await storage.putObject(ownKey, new Uint8Array([1]), 'application/octet-stream')
    await admin.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      await tx`SELECT set_config('app.tenant_id', ${nsTenantId}, true)`
      await tx.unsafe(
        `INSERT INTO attachments (tenant_id, page_id, filename, content_type, s3_key, status, confirmed_at)
         VALUES ($1, $2, 'own-deleted.bin', 'application/octet-stream', $3, 'deleted', now())`,
        [nsTenantId, nsPageId, ownKey],
      )
    })

    await runStorageGc()

    expect(storage.objs.has(ownKey), 'the object is left for the purge outbox').toBe(true)
    const [row] = await admin.unsafe(`SELECT 1 FROM ${schema}.attachments WHERE s3_key = $1`, [ownKey])
    expect(row).toBeUndefined()
    const queued = await admin<{ kind: string; tenant_id: string }[]>`SELECT kind, tenant_id FROM storage_purge_outbox WHERE s3_key = ${ownKey}`
    expect(queued).toEqual([{ kind: 'attachment', tenant_id: nsTenantId }])
    await admin`DELETE FROM storage_purge_outbox WHERE s3_key = ${ownKey}`.catch(() => {})
  }, 15_000)
})
