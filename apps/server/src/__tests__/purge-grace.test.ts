// The object is removed only after the 14-day grace, so a point-in-time restore of the database still
// finds its bytes.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import type { StorageDriver } from '../storage/index.js'
import { createSpace, setSpaceIconImage, clearSpaceIconImage } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import { setAvatar, clearAvatar } from '../routes/account.js'
import { setTenantLogo, clearTenantLogo } from '../routes/branding.js'
import { deleteAttachment, downloadAttachment, inlineAttachment } from '../routes/attachments.js'
import { drainStoragePurgeOutbox, enqueueStoragePurge, PURGE_GRACE_DAYS } from '../storage/purge-outbox.js'
import { runStorageGc } from '../scripts/storage-gc.js'
import { privateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const searchDriver = new LogicalSearchDriver()
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d5d61d0000000049454e44ae426082', 'hex')
const b64 = PNG.toString('base64')

// Records every put and delete the driver is asked for.
function recordingStorage() {
  const objs = new Map<string, Uint8Array>()
  const puts: string[] = []
  const deletes: string[] = []
  const storage = {
    async putObject(k: string, b: Uint8Array) { objs.set(k, b); puts.push(k) },
    async deleteObject(k: string) { objs.delete(k); deletes.push(k) },
    async headObject(k: string) { if (!objs.has(k)) throw new Error('not found'); return { size: objs.get(k)!.length } },
    async listObjects(prefix: string) { return [...objs.keys()].filter((k) => k.startsWith(prefix)) },
  } as unknown as StorageDriver
  return { storage, objs, puts, deletes }
}

let TENANT: string
let db: TenantDb
let dispose: () => Promise<void>
let spaceId: string
const outbox = (kind?: string) => admin<{ kind: string; s3_key: string; source: string; tenant_id: string }[]>`
  SELECT kind, s3_key, source, tenant_id FROM storage_purge_outbox WHERE tenant_id = ${TENANT} ${kind ? admin`AND kind = ${kind}` : admin``} ORDER BY created_at, id`
const memberKey = async () => (await admin<{ k: string | null }[]>`SELECT avatar_image_key AS k FROM members WHERE tenant_id = ${TENANT} AND sub = 'dev-user'`)[0]!.k
const iconKey = async () => (await admin<{ k: string | null }[]>`SELECT icon_image_key AS k FROM space_settings WHERE space_id = ${spaceId}`)[0]?.k ?? null
const logoKey = async () => (await admin<{ k: string | null }[]>`SELECT logo_key AS k FROM tenant_settings WHERE tenant_id = ${TENANT}`)[0]?.k ?? null

beforeAll(async () => {
  const t = await privateTenant(admin, 'pgrace')
  TENANT = t.id
  dispose = t.dispose
  const tenant = (await new TenantRegistry(pool).findBySlug('pgrace'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'business', name: 'purge grace' })).id
}, 120_000)
afterAll(async () => {
  await admin.unsafe(`DROP TRIGGER IF EXISTS zz_purge_fail_pgrace ON storage_purge_outbox`).catch(() => {})
  await admin.unsafe(`DROP FUNCTION IF EXISTS zz_purge_fail_pgrace()`).catch(() => {})
  await admin`DELETE FROM storage_purge_outbox WHERE tenant_id = ${TENANT}`.catch(() => {})
  await db.release().catch(() => {})
  await dispose().catch(() => {})
  await admin.end(); await pool.end()
}, 120_000)
beforeEach(async () => {
  await admin`DELETE FROM storage_purge_outbox WHERE tenant_id = ${TENANT}`
})

describe('replacing an avatar, space icon or logo queues the old object', () => {
  it('queues the old avatar on replace and on clear, deleting nothing', async () => {
    const { storage, puts, deletes } = recordingStorage()
    await setAvatar(db, storage, { tenantId: TENANT, subject: 'dev-user', dataBase64: b64 })
    const first = (await memberKey())!
    expect(first).toBe(puts[0])
    expect(await outbox(), 'the first set replaces nothing').toEqual([])
    await setAvatar(db, storage, { tenantId: TENANT, subject: 'dev-user', dataBase64: b64 })
    const second = (await memberKey())!
    expect(second).toBe(puts[1])
    expect((await outbox()).map((r) => [r.kind, r.s3_key, r.source, r.tenant_id])).toEqual([['member_avatar', first, 'producer', TENANT]])
    await clearAvatar(db, { tenantId: TENANT, subject: 'dev-user' })
    expect(await memberKey()).toBeNull()
    expect((await outbox()).map((r) => r.s3_key)).toEqual([first, second])
    expect(deletes, 'no object is deleted at request time').toEqual([])
  })

  it('queues the old space icon on replace and on clear, deleting nothing', async () => {
    const { storage, puts, deletes } = recordingStorage()
    const args = { spaceId, tenantId: TENANT, userId: 'dev-user' }
    await setSpaceIconImage(db, fgaClient, storage, { ...args, dataBase64: b64 })
    const first = (await iconKey())!
    await setSpaceIconImage(db, fgaClient, storage, { ...args, dataBase64: b64 })
    const second = (await iconKey())!
    expect([first, second]).toEqual(puts)
    expect((await outbox()).map((r) => [r.kind, r.s3_key])).toEqual([['space_icon', first]])
    await clearSpaceIconImage(db, fgaClient, args)
    expect(await iconKey()).toBeNull()
    expect((await outbox()).map((r) => [r.kind, r.s3_key])).toEqual([['space_icon', first], ['space_icon', second]])
    expect(deletes).toEqual([])
  })

  it('queues the old logo on replace and on clear, deleting nothing', async () => {
    const { storage, puts, deletes } = recordingStorage()
    const args = { tenantId: TENANT, userId: 'dev-user', plan: 'business' }
    await setTenantLogo(db, fgaClient, storage, { ...args, dataBase64: b64 })
    const first = (await logoKey())!
    await setTenantLogo(db, fgaClient, storage, { ...args, dataBase64: b64 })
    const second = (await logoKey())!
    expect([first, second]).toEqual(puts)
    expect((await outbox()).map((r) => [r.kind, r.s3_key])).toEqual([['tenant_logo', first]])
    await clearTenantLogo(db, fgaClient, { tenantId: TENANT, userId: 'dev-user' })
    expect(await logoKey()).toBeNull()
    expect((await outbox()).map((r) => [r.kind, r.s3_key])).toEqual([['tenant_logo', first], ['tenant_logo', second]])
    expect(deletes).toEqual([])
  })

  it('records every superseded key under concurrent replaces', async () => {
    const { storage, puts } = recordingStorage()
    await setAvatar(db, storage, { tenantId: TENANT, subject: 'dev-user', dataBase64: b64 })
    const start = (await memberKey())!
    const other = await acquireTenantDb((await new TenantRegistry(pool).findBySlug('pgrace'))!)
    try {
      await Promise.all([
        setAvatar(db, storage, { tenantId: TENANT, subject: 'dev-user', dataBase64: b64 }),
        setAvatar(other, storage, { tenantId: TENANT, subject: 'dev-user', dataBase64: b64 }),
      ])
    } finally { await other.release() }
    const final = (await memberKey())!
    const queued = (await outbox()).map((r) => r.s3_key)
    expect(new Set(puts).size, 'three distinct objects were stored').toBe(3)
    // Reading the old key outside the transaction would let both writers see `start` and lose a key.
    expect(new Set([...queued, final])).toEqual(new Set([start, ...puts.slice(1)]))
    expect(queued.length).toBe(2)
    expect(queued).not.toContain(final)
  })

  it('rolls back the row change when the enqueue fails', async () => {
    const { storage } = recordingStorage()
    const failKey = `avatars/fail-pgrace-${Date.now().toString(36)}.png`
    await admin`UPDATE members SET avatar_image_key = ${failKey} WHERE tenant_id = ${TENANT} AND sub = 'dev-user'`
    // A trigger rejects the purge row for this key. Dropped in afterAll, and first here in case a run died.
    await admin.unsafe(`DROP TRIGGER IF EXISTS zz_purge_fail_pgrace ON storage_purge_outbox`)
    await admin.unsafe(`CREATE OR REPLACE FUNCTION zz_purge_fail_pgrace() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.s3_key LIKE 'avatars/fail-pgrace-%' THEN RAISE EXCEPTION 'refused (1456 test)'; END IF; RETURN NEW; END $$`)
    await admin.unsafe(`CREATE TRIGGER zz_purge_fail_pgrace BEFORE INSERT ON storage_purge_outbox FOR EACH ROW EXECUTE FUNCTION zz_purge_fail_pgrace()`)
    try {
      await expect(setAvatar(db, storage, { tenantId: TENANT, subject: 'dev-user', dataBase64: b64 })).rejects.toThrow()
      expect(await memberKey(), 'the member row was rolled back with the failed enqueue').toBe(failKey)
      await expect(clearAvatar(db, { tenantId: TENANT, subject: 'dev-user' })).rejects.toThrow()
      expect(await memberKey()).toBe(failKey)
      expect(await outbox()).toEqual([])
    } finally {
      await admin.unsafe(`DROP TRIGGER IF EXISTS zz_purge_fail_pgrace ON storage_purge_outbox`)
      await admin.unsafe(`DROP FUNCTION IF EXISTS zz_purge_fail_pgrace()`)
      await admin`UPDATE members SET avatar_image_key = NULL WHERE tenant_id = ${TENANT} AND sub = 'dev-user'`
    }
  })

  it('drain removes the object only after the grace', async () => {
    const { storage, objs } = recordingStorage()
    await setAvatar(db, storage, { tenantId: TENANT, subject: 'dev-user', dataBase64: b64 })
    const old = (await memberKey())!
    await setAvatar(db, storage, { tenantId: TENANT, subject: 'dev-user', dataBase64: b64 })
    expect(objs.has(old), 'still stored right after the replace').toBe(true)
    await admin`UPDATE storage_purge_outbox SET created_at = now() - interval '13 days' WHERE tenant_id = ${TENANT}`
    await drainStoragePurgeOutbox(storage)
    expect(objs.has(old), 'inside the grace').toBe(true)
    await admin`UPDATE storage_purge_outbox SET created_at = now() - interval '15 days' WHERE tenant_id = ${TENANT}`
    await drainStoragePurgeOutbox(storage)
    expect(objs.has(old), 'after the grace').toBe(false)
    expect(await outbox()).toEqual([])
  })
})

describe('logo purges re-check references like the other kinds', () => {
  it('queues a purge only once no tenant_settings row names the key', async () => {
    const key = `branding/${TENANT}/logo-frozen-pgrace-${Date.now().toString(36)}.png`
    await admin`INSERT INTO tenant_settings (tenant_id, logo_key, logo_content_type) VALUES (${TENANT}, ${key}, 'image/png')
                ON CONFLICT (tenant_id) DO UPDATE SET logo_key = ${key}, logo_content_type = 'image/png'`
    await admin.begin((tx) => enqueueStoragePurge(tx as never, { tenantId: TENANT, kind: 'tenant_logo', s3Key: key }))
    expect(await outbox('tenant_logo'), 'a row still names the key (a promoted tenant\'s frozen copy, for instance)').toEqual([])
    await admin`UPDATE tenant_settings SET logo_key = NULL, logo_content_type = NULL WHERE tenant_id = ${TENANT}`
    await admin.begin((tx) => enqueueStoragePurge(tx as never, { tenantId: TENANT, kind: 'tenant_logo', s3Key: key }))
    expect((await outbox('tenant_logo')).map((r) => r.s3_key)).toEqual([key])
  })

  it('keeps a logo that is referenced again', async () => {
    const { storage, objs } = recordingStorage()
    const key = `branding/${TENANT}/logo-inv-pgrace-${Date.now().toString(36)}.png`
    await storage.putObject(key, new Uint8Array([7]), 'image/png')
    await admin`UPDATE tenant_settings SET logo_key = ${key}, logo_content_type = 'image/png' WHERE tenant_id = ${TENANT}`
    await admin`INSERT INTO storage_purge_outbox (tenant_id, kind, s3_key, source, created_at) VALUES (${TENANT}, 'tenant_logo', ${key}, 'inventory', now() - interval '20 days')`
    await drainStoragePurgeOutbox(storage)
    expect(objs.has(key), 'the object survives: the logo is referenced again').toBe(true)
    expect(await outbox('tenant_logo')).toEqual([])
    await admin`UPDATE tenant_settings SET logo_key = NULL, logo_content_type = NULL WHERE tenant_id = ${TENANT}`
  })
})

describe('deleting an attachment removes the row and queues the object', () => {
  let pageId: string
  const keyFor = (tag: string) => `${TENANT}/pages/${pageId}/${tag}-${Date.now().toString(36)}/f.png`
  const insert = async (key: string, status: 'confirmed' | 'deleted') =>
    (await admin<{ id: string }[]>`INSERT INTO attachments (tenant_id, page_id, filename, content_type, size_bytes, s3_key, status, confirmed_at)
                                  VALUES (${TENANT}, ${pageId}, 'f.png', 'image/png', 10, ${key}, ${status}, now()) RETURNING id`)[0]!.id

  beforeAll(async () => {
    pageId = (await createPage(db, fgaClient, searchDriver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'attachments' })).id
  }, 60_000)

  it('removes the row at once and keeps the object for a restored row', async () => {
    const { storage, objs, deletes } = recordingStorage()
    const key = keyFor('a')
    await storage.putObject(key, new Uint8Array([1, 2, 3]), 'image/png')
    const id = await insert(key, 'confirmed')
    await deleteAttachment(db, fgaClient, { id, userId: 'dev-user' })
    expect((await admin`SELECT 1 FROM attachments WHERE id = ${id}`).length, 'the row is gone').toBe(0)
    expect((await outbox()).map((r) => [r.kind, r.s3_key])).toEqual([['attachment', key]])
    expect(deletes, 'no object is deleted at request time').toEqual([])
    // A restore within the grace still finds the object.
    const restored = await insert(key, 'confirmed')
    expect(objs.has(key)).toBe(true)
    await admin`UPDATE storage_purge_outbox SET created_at = now() - interval '13 days' WHERE tenant_id = ${TENANT}`
    await drainStoragePurgeOutbox(storage)
    expect(objs.has(key), 'inside the grace').toBe(true)
    await admin`DELETE FROM attachments WHERE id = ${restored}`
  })

  it('returns 404 from every delivery route and on a second delete', async () => {
    const { storage } = recordingStorage()
    const key = keyFor('b')
    const id = await insert(key, 'confirmed')
    await deleteAttachment(db, fgaClient, { id, userId: 'dev-user' })
    for (const subject of ['user:dev-user', 'user:stranger-pgrace']) {
      await expect(downloadAttachment(db, storage, fgaClient, { id, subject }), `download ${subject}`).rejects.toMatchObject({ statusCode: 404 })
      await expect(inlineAttachment(db, storage, fgaClient, { id, subject }), `inline ${subject}`).rejects.toMatchObject({ statusCode: 404 })
    }
    await expect(deleteAttachment(db, fgaClient, { id, userId: 'dev-user' })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('collects a legacy soft-deleted row by queueing its purge', async () => {
    const { storage, deletes } = recordingStorage()
    const key = keyFor('legacy')
    const id = await insert(key, 'deleted')
    await expect(downloadAttachment(db, storage, fgaClient, { id, subject: 'user:dev-user' })).rejects.toMatchObject({ statusCode: 404 })
    await expect(inlineAttachment(db, storage, fgaClient, { id, subject: 'user:dev-user' })).rejects.toMatchObject({ statusCode: 404 })
    await expect(deleteAttachment(db, fgaClient, { id, userId: 'dev-user' })).rejects.toMatchObject({ statusCode: 404 })
    await runStorageGc(storage)
    expect((await admin`SELECT 1 FROM attachments WHERE id = ${id}`).length, 'the collector removed the row').toBe(0)
    expect((await outbox()).map((r) => [r.kind, r.s3_key])).toEqual([['attachment', key]])
    expect(deletes.includes(key), 'and deleted no object itself').toBe(false)
  }, 60_000)
})
