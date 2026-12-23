import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples, deleteObjectTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import type { StorageDriver } from '../storage/index.js'
import { createPage, deletePage } from '../routes/pages.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { namespaceSchema, promoteTenantToNamespace } from '../db/namespace.js'
import { drainStoragePurgeOutbox } from '../storage/purge-outbox.js'
import { buildApp } from '../app.js'
import { ensureMembers } from './helpers/membership.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()

function fakeStorage() {
  const objs = new Map<string, Uint8Array>()
  return {
    objs,
    async putObject(k: string, b: Uint8Array) { objs.set(k, b) },
    async deleteObject(k: string) { objs.delete(k) },
    async listObjects(prefix: string) { return [...objs.keys()].filter((k) => k.startsWith(prefix)) },
  } as unknown as StorageDriver & { objs: Map<string, Uint8Array> }
}

const purgeRows = (s3Keys: string[]) => admin<{ id: string; tenant_id: string | null; kind: string; s3_key: string; source: string; created_at: Date }[]>`
  SELECT id, tenant_id, kind, s3_key, source, created_at FROM storage_purge_outbox WHERE s3_key = ANY(${s3Keys})`
const cleanupPurgeRows = (s3Keys: string[]) => admin`DELETE FROM storage_purge_outbox WHERE s3_key = ANY(${s3Keys})`

describe('physicalDeletePage producer', () => {
  let tenant: Tenant, db: TenantDb, spaceId: string
  const grants: { user: string; relation: string; object: string }[] = []

  beforeAll(async () => {
    tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
    db = await acquireTenantDb(tenant)
    spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: 'free', name: `purgeoutbox-${Date.now().toString(36)}` })).id
  }, 30_000)

  afterAll(async () => {
    await deleteObjectTuples(fgaClient, `space:${spaceId}`).catch(() => {})
    await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
    await db.release()
  }, 30_000)

  it('enqueues one row per attachment of the purged page, whatever its status', async () => {
    const page = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'spo-page' })
    const confirmedKey = `${tenant.id}/pages/${page.id}/att-1/confirmed.png`
    const deletedKey = `${tenant.id}/pages/${page.id}/att-2/deleted.png`
    await admin`INSERT INTO attachments (tenant_id, page_id, filename, content_type, size_bytes, s3_key, status, confirmed_at)
                VALUES (${tenant.id}, ${page.id}, 'confirmed.png', 'image/png', 10, ${confirmedKey}, 'confirmed', now())`
    await admin`INSERT INTO attachments (tenant_id, page_id, filename, content_type, size_bytes, s3_key, status)
                VALUES (${tenant.id}, ${page.id}, 'deleted.png', 'image/png', 10, ${deletedKey}, 'deleted')`
    try {
      await deletePage(db, fgaClient, driver, { pageId: page.id, userId: 'dev-user' })
      const rows = await purgeRows([confirmedKey, deletedKey])
      expect(rows.map((r) => r.s3_key).sort()).toEqual([confirmedKey, deletedKey].sort())
      for (const r of rows) {
        expect(r.tenant_id).toBe(tenant.id)
        expect(r.kind).toBe('attachment')
        expect(r.source).toBe('producer')
      }
      // The attachment rows are gone too. The namespace test below is what shows the enqueue comes
      // from RETURNING.
      const [remaining] = await admin`SELECT 1 FROM attachments WHERE page_id = ${page.id}`
      expect(remaining).toBeUndefined()
    } finally {
      await cleanupPurgeRows([confirmedKey, deletedKey])
      await admin`DELETE FROM pages WHERE id = ${page.id}`.catch(() => {})
      await deleteObjectTuples(fgaClient, `page:${page.id}`).catch(() => {})
    }
  }, 20_000)
})

describe('deleteSpace producer', () => {
  let tenant: Tenant, db: TenantDb

  beforeAll(async () => {
    tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
    db = await acquireTenantDb(tenant)
  }, 30_000)

  afterAll(async () => {
    await db.release()
  }, 30_000)

  it('enqueues both pages\' attachments and the space icon on space delete', async () => {
    const spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: 'free', name: `purgeoutbox-space-${Date.now().toString(36)}` })).id
    const p1 = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'p1' })
    const p2 = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'p2' })
    const key1 = `${tenant.id}/pages/${p1.id}/a1/f.png`
    const key2 = `${tenant.id}/pages/${p2.id}/a2/f.png`
    const iconKey = `spaces/${spaceId}/icon-${Date.now().toString(36)}.png`
    await admin`INSERT INTO attachments (tenant_id, page_id, filename, content_type, size_bytes, s3_key, status, confirmed_at)
                VALUES (${tenant.id}, ${p1.id}, 'f.png', 'image/png', 10, ${key1}, 'confirmed', now())`
    await admin`INSERT INTO attachments (tenant_id, page_id, filename, content_type, size_bytes, s3_key, status, confirmed_at)
                VALUES (${tenant.id}, ${p2.id}, 'f.png', 'image/png', 10, ${key2}, 'confirmed', now())`
    await admin`INSERT INTO space_settings (space_id, tenant_id, icon_image_key, icon_image_content_type, updated_at)
                VALUES (${spaceId}, ${tenant.id}, ${iconKey}, 'image/png', now())
                ON CONFLICT (space_id) DO UPDATE SET icon_image_key = ${iconKey}, icon_image_content_type = 'image/png'`
    try {
      await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' })
      const rows = await purgeRows([key1, key2, iconKey])
      expect(rows.map((r) => r.s3_key).sort()).toEqual([key1, key2, iconKey].sort())
      const bySrcKey = new Map(rows.map((r) => [r.s3_key, r]))
      expect(bySrcKey.get(key1)?.kind).toBe('attachment')
      expect(bySrcKey.get(key2)?.kind).toBe('attachment')
      expect(bySrcKey.get(iconKey)?.kind).toBe('space_icon')
      // The space's page rows are deleted explicitly here.
      const [p1Row] = await admin`SELECT 1 FROM pages WHERE id = ${p1.id}`
      expect(p1Row).toBeUndefined()
    } finally {
      await cleanupPurgeRows([key1, key2, iconKey])
      await admin`DELETE FROM pages WHERE id IN (${p1.id}, ${p2.id})`.catch(() => {})
      await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
      await deleteObjectTuples(fgaClient, `page:${p1.id}`).catch(() => {})
      await deleteObjectTuples(fgaClient, `page:${p2.id}`).catch(() => {})
      await deleteObjectTuples(fgaClient, `space:${spaceId}`).catch(() => {})
    }
  }, 20_000)

  it('does not enqueue a space_icon row when the space never had one', async () => {
    const spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: 'free', name: `purgeoutbox-noicon-${Date.now().toString(36)}` })).id
    try {
      await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' })
      const [row] = await admin`SELECT 1 FROM storage_purge_outbox WHERE kind = 'space_icon' AND tenant_id = ${tenant.id} AND s3_key LIKE ${`spaces/${spaceId}/%`}`
      expect(row).toBeUndefined()
    } finally {
      await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
      await deleteObjectTuples(fgaClient, `space:${spaceId}`).catch(() => {})
    }
  }, 20_000)
})

describe('member-removal producer (members.ts choke point)', () => {
  const TENANT = 'tenant_dev'
  const HOST = 'dev.localhost'
  const dev = { host: HOST, authorization: 'Bearer dev-token' } // dev-user is admin
  let app: FastifyInstance

  beforeAll(async () => {
    app = await buildApp()
    await app.ready()
  }, 30_000)

  afterAll(async () => {
    await app.close()
  }, 30_000)

  it('enqueues a member_avatar row when the removed member had an avatar', async () => {
    const sub = `purgeoutbox-member-${Date.now().toString(36)}`
    const avatarKey = `avatars/${sub}-${Date.now().toString(36)}.png`
    await ensureMembers(TENANT, [sub])
    await admin`INSERT INTO members (tenant_id, sub, role, avatar_image_key, avatar_image_content_type)
                VALUES (${TENANT}, ${sub}, 'member', ${avatarKey}, 'image/png') ON CONFLICT DO NOTHING`
    try {
      const r = await app.inject({ method: 'DELETE', url: `/members/${sub}`, headers: dev })
      expect(r.statusCode).toBe(204)
      const rows = await purgeRows([avatarKey])
      expect(rows.length).toBe(1)
      expect(rows[0].kind).toBe('member_avatar')
      expect(rows[0].source).toBe('producer')
      expect(rows[0].tenant_id).toBe(TENANT)
      const [memberRow] = await admin`SELECT 1 FROM members WHERE sub = ${sub}`
      expect(memberRow).toBeUndefined()
    } finally {
      await cleanupPurgeRows([avatarKey])
      await deleteTuples(fgaClient, [{ user: `user:${sub}`, relation: 'member', object: `tenant:${TENANT}` }]).catch(() => {})
      await admin`DELETE FROM members WHERE sub = ${sub}`.catch(() => {})
    }
  }, 20_000)

  it('enqueues nothing when the removed member had no avatar', async () => {
    const sub = `purgeoutbox-noavatar-${Date.now().toString(36)}`
    await ensureMembers(TENANT, [sub])
    await admin`INSERT INTO members (tenant_id, sub, role) VALUES (${TENANT}, ${sub}, 'member') ON CONFLICT DO NOTHING`
    try {
      const r = await app.inject({ method: 'DELETE', url: `/members/${sub}`, headers: dev })
      expect(r.statusCode).toBe(204)
      const [row] = await admin`SELECT 1 FROM storage_purge_outbox WHERE kind = 'member_avatar' AND tenant_id = ${TENANT} AND s3_key LIKE ${`avatars/${sub}%`}`
      expect(row).toBeUndefined()
    } finally {
      await deleteTuples(fgaClient, [{ user: `user:${sub}`, relation: 'member', object: `tenant:${TENANT}` }]).catch(() => {})
      await admin`DELETE FROM members WHERE sub = ${sub}`.catch(() => {})
    }
  }, 20_000)
})

// `ns_<tenant>` tables have no foreign keys (`LIKE ... INCLUDING ALL` does not copy them), so child
// pages must be deleted explicitly with `id = ANY(ids)`. Otherwise a child page would survive while its
// attachments are deleted.
describe('physicalDeletePage in a namespace tenant', () => {
  const nsTenantId = `nstest_spo_${Date.now().toString(36)}`
  const schema = namespaceSchema(nsTenantId)
  const nsTenant = { id: nsTenantId, slug: nsTenantId, plan: 'free', isolation: 'logical' as const, seatQuantity: null }
  const spaceId = `ns-spo-space-${Date.now().toString(36)}`
  const rootId = `ns-spo-root-${Date.now().toString(36)}`
  const childId = `ns-spo-child-${Date.now().toString(36)}`
  const rootKey = `${nsTenantId}/pages/${rootId}/a1/f.png`
  const childKey = `${nsTenantId}/pages/${childId}/a2/f.png`
  const grants: { user: string; relation: string; object: string }[] = [
    { user: 'user:dev-user', relation: 'manager', object: `space:${spaceId}` },
    { user: `space:${spaceId}`, relation: 'space', object: `page:${rootId}` },
  ]

  beforeAll(async () => {
    await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${nsTenantId}, ${nsTenantId}, 'free', 'logical') ON CONFLICT (id) DO NOTHING`
    await promoteTenantToNamespace(nsTenant, admin)
    await admin.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      await tx`SELECT set_config('app.tenant_id', ${nsTenantId}, true)`
      await tx.unsafe(`INSERT INTO ${schema}.pages (id, tenant_id, space_id, title) VALUES ($1, $2, $3, 'ns-spo root')`, [rootId, nsTenantId, spaceId])
      await tx.unsafe(`INSERT INTO ${schema}.pages (id, tenant_id, space_id, parent_id, title) VALUES ($1, $2, $3, $4, 'ns-spo child')`, [childId, nsTenantId, spaceId, rootId])
      await tx.unsafe(`INSERT INTO ${schema}.attachments (tenant_id, page_id, filename, content_type, s3_key, status, confirmed_at) VALUES ($1, $2, 'f.png', 'image/png', $3, 'confirmed', now())`, [nsTenantId, rootId, rootKey])
      await tx.unsafe(`INSERT INTO ${schema}.attachments (tenant_id, page_id, filename, content_type, s3_key, status, confirmed_at) VALUES ($1, $2, 'f.png', 'image/png', $3, 'confirmed', now())`, [nsTenantId, childId, childKey])
    })
    await writeTuples(fgaClient, grants)
  }, 30_000)

  afterAll(async () => {
    await deleteTuples(fgaClient, grants).catch(() => {})
    await deleteObjectTuples(fgaClient, `page:${rootId}`).catch(() => {})
    await deleteObjectTuples(fgaClient, `page:${childId}`).catch(() => {})
    await cleanupPurgeRows([rootKey, childKey]).catch(() => {})
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${nsTenantId}`.catch(() => {})
  }, 30_000)

  it('deletes the child page row along with its attachments', async () => {
    const nsDb = await acquireTenantDb({ ...nsTenant, isolation: 'namespace' } as unknown as Tenant)
    try {
      await deletePage(nsDb, fgaClient, driver, { pageId: rootId, userId: 'dev-user' })
    } finally {
      await nsDb.release()
    }
    // The child's attachment and page row are deleted together.
    const rows = await purgeRows([rootKey, childKey])
    expect(rows.map((r) => r.s3_key).sort()).toEqual([rootKey, childKey].sort())
    const [childRow] = await admin.unsafe(`SELECT 1 FROM ${schema}.pages WHERE id = $1`, [childId])
    expect(childRow).toBeUndefined() // the child's own row is gone
    const [rootRow] = await admin.unsafe(`SELECT 1 FROM ${schema}.pages WHERE id = $1`, [rootId])
    expect(rootRow).toBeUndefined()
  }, 20_000)
})

// A namespace tenant's frozen `public`-schema copy is kept permanently, so keys it names must not be
// purged even when the live `ns_<tenant>` row is deleted.
describe('frozen public-schema copy guard', () => {
  const nsTenantId = `nstest_frozen_${Date.now().toString(36)}`
  const schema = namespaceSchema(nsTenantId)
  const nsTenant = { id: nsTenantId, slug: nsTenantId, plan: 'free', isolation: 'logical' as const, seatQuantity: null }

  beforeAll(async () => {
    await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${nsTenantId}, ${nsTenantId}, 'free', 'logical') ON CONFLICT (id) DO NOTHING`
    await promoteTenantToNamespace(nsTenant, admin) // freezes this tenant's public.space_settings/members rows
  }, 30_000)

  afterAll(async () => {
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${nsTenantId}`.catch(() => {})
  }, 30_000)

  it('does not enqueue an icon key the frozen public copy still names', async () => {
    const spaceId = `ns-frozen-space-${Date.now().toString(36)}`
    const frozenKey = `spaces/${spaceId}/icon-frozen.png`
    // Seed the frozen public copy directly. space_settings' composite FK needs the public.spaces row too.
    await admin`INSERT INTO public.spaces (id, tenant_id, name) VALUES (${spaceId}, ${nsTenantId}, 'ns-frozen-public')`
    await admin`INSERT INTO public.space_settings (space_id, tenant_id, icon_image_key, icon_image_content_type, updated_at)
                VALUES (${spaceId}, ${nsTenantId}, ${frozenKey}, 'image/png', now())
                ON CONFLICT (space_id) DO UPDATE SET icon_image_key = ${frozenKey}`
    // The ns_<tenant> copy names the same key.
    await admin.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      await tx`SELECT set_config('app.tenant_id', ${nsTenantId}, true)`
      await tx.unsafe(`INSERT INTO ${schema}.spaces (id, tenant_id, name) VALUES ($1, $2, 'ns-frozen')`, [spaceId, nsTenantId])
      await tx.unsafe(
        `INSERT INTO ${schema}.space_settings (space_id, tenant_id, icon_image_key, icon_image_content_type, updated_at) VALUES ($1, $2, $3, 'image/png', now())`,
        [spaceId, nsTenantId, frozenKey],
      )
    })
    const grant = { user: 'user:dev-user', relation: 'manager', object: `space:${spaceId}` }
    await writeTuples(fgaClient, [grant])
    try {
      const nsDb = await acquireTenantDb({ ...nsTenant, isolation: 'namespace' } as unknown as Tenant)
      try {
        await deleteSpace(nsDb, fgaClient, driver, { tenantId: nsTenantId, spaceId, userId: 'dev-user' })
      } finally {
        await nsDb.release()
      }
      const [row] = await admin`SELECT 1 FROM storage_purge_outbox WHERE s3_key = ${frozenKey}`
      expect(row).toBeUndefined() // not enqueued: the frozen copy still names it
      // The frozen public row is untouched.
      const [pub] = await admin`SELECT icon_image_key FROM public.space_settings WHERE space_id = ${spaceId}`
      expect(pub?.icon_image_key).toBe(frozenKey)
    } finally {
      await deleteTuples(fgaClient, [grant]).catch(() => {})
      await admin`DELETE FROM public.space_settings WHERE space_id = ${spaceId}`.catch(() => {})
      await admin`DELETE FROM public.spaces WHERE id = ${spaceId}`.catch(() => {})
      await admin`DELETE FROM storage_purge_outbox WHERE s3_key = ${frozenKey}`.catch(() => {})
      await deleteObjectTuples(fgaClient, `space:${spaceId}`).catch(() => {})
    }
  }, 20_000)
})

describe('drain grace period and inventory re-check', () => {
  it('skips rows younger than 14 days and processes older ones', async () => {
    const storage = fakeStorage()
    const youngKey = `spo-drain-young-${Date.now().toString(36)}`
    const oldKey = `spo-drain-old-${Date.now().toString(36)}`
    await storage.putObject(oldKey, new Uint8Array([1]), 'application/octet-stream')
    const [young] = await admin<{ id: string }[]>`
      INSERT INTO storage_purge_outbox (tenant_id, kind, s3_key, source, created_at)
      VALUES ('tenant_dev', 'attachment', ${youngKey}, 'producer', now()) RETURNING id`
    const [old] = await admin<{ id: string }[]>`
      INSERT INTO storage_purge_outbox (tenant_id, kind, s3_key, source, created_at)
      VALUES ('tenant_dev', 'attachment', ${oldKey}, 'producer', now() - interval '20 days') RETURNING id`
    try {
      await drainStoragePurgeOutbox(storage)
      const [youngRow] = await admin`SELECT 1 FROM storage_purge_outbox WHERE id = ${young.id}`
      expect(youngRow).toBeTruthy() // grace period not elapsed
      const [oldRow] = await admin`SELECT 1 FROM storage_purge_outbox WHERE id = ${old.id}`
      expect(oldRow).toBeUndefined() // drained
      expect(storage.objs.has(oldKey)).toBe(false)
    } finally {
      await admin`DELETE FROM storage_purge_outbox WHERE id IN (${young.id}, ${old.id})`.catch(() => {})
    }
  }, 20_000)

  it('dequeues an inventory row whose key is still referenced without deleting it', async () => {
    const tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
    const db = await acquireTenantDb(tenant)
    const spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: 'free', name: `spo-stillref-${Date.now().toString(36)}` })).id
    const page = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'stillref' })
    const liveKey = `${tenant.id}/pages/${page.id}/a1/still-live.png`
    const storage = fakeStorage()
    await storage.putObject(liveKey, new Uint8Array([9]), 'application/octet-stream')
    await admin`INSERT INTO attachments (tenant_id, page_id, filename, content_type, size_bytes, s3_key, status, confirmed_at)
                VALUES (${tenant.id}, ${page.id}, 'f.png', 'image/png', 9, ${liveKey}, 'confirmed', now())`
    const [row] = await admin<{ id: string }[]>`
      INSERT INTO storage_purge_outbox (tenant_id, kind, s3_key, source, created_at)
      VALUES (${tenant.id}, 'attachment', ${liveKey}, 'inventory', now() - interval '20 days') RETURNING id`
    try {
      await drainStoragePurgeOutbox(storage)
      const [purgeRow] = await admin`SELECT 1 FROM storage_purge_outbox WHERE id = ${row.id}`
      expect(purgeRow).toBeUndefined() // dequeued as still referenced
      expect(storage.objs.has(liveKey)).toBe(true) // the object was not deleted
      const [attRow] = await admin`SELECT 1 FROM attachments WHERE s3_key = ${liveKey}`
      expect(attRow).toBeTruthy()
    } finally {
      await admin`DELETE FROM storage_purge_outbox WHERE id = ${row.id}`.catch(() => {})
      await admin`DELETE FROM attachments WHERE s3_key = ${liveKey}`.catch(() => {})
      await admin`DELETE FROM pages WHERE id = ${page.id}`.catch(() => {})
      await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
      await deleteObjectTuples(fgaClient, `page:${page.id}`).catch(() => {})
      await deleteObjectTuples(fgaClient, `space:${spaceId}`).catch(() => {})
      await db.release()
    }
  }, 20_000)
})

// At-least-once retry relies on deleting an absent key being a no-op. Uses the real storage driver.
describe('deleteObject idempotency against the real storage driver', () => {
  it('deleting an already-absent key twice never throws', async () => {
    const storage = new LogicalStorageDriver()
    await storage.ensureBucket()
    const neverWrittenKey = `spo-idempotent-${Date.now().toString(36)}/never-written.png`
    await expect(storage.deleteObject(neverWrittenKey)).resolves.toBeUndefined()
    await expect(storage.deleteObject(neverWrittenKey)).resolves.toBeUndefined()
  }, 20_000)
})

// Migration 141's CHECK constraint (a null tenant_id is only allowed for inventory rows of tenant-less
// kinds) and its inventory dedupe index.
describe('storage_purge_outbox schema invariants', () => {
  it('storage_purge_outbox_tenant_id_shape rejects a null tenant_id where required', async () => {
    await expect(admin`
      INSERT INTO storage_purge_outbox (tenant_id, kind, s3_key, source) VALUES (NULL, 'space_icon', 'schema-check-1', 'producer')
    `).rejects.toThrow(/storage_purge_outbox_tenant_id_shape/)
    await expect(admin`
      INSERT INTO storage_purge_outbox (tenant_id, kind, s3_key, source) VALUES (NULL, 'attachment', 'schema-check-2', 'inventory')
    `).rejects.toThrow(/storage_purge_outbox_tenant_id_shape/)
    // The one shape the CHECK actually allows with a null tenant_id.
    const [ok] = await admin<{ id: string }[]>`
      INSERT INTO storage_purge_outbox (tenant_id, kind, s3_key, source) VALUES (NULL, 'space_icon', 'schema-check-3', 'inventory') RETURNING id`
    await admin`DELETE FROM storage_purge_outbox WHERE id = ${ok.id}`
  }, 15_000)

  it('ignores a re-scan of a key that is still queued', async () => {
    const key = `schema-dedupe-${Date.now().toString(36)}`
    await admin`INSERT INTO storage_purge_outbox (tenant_id, kind, s3_key, source) VALUES (NULL, 'space_icon', ${key}, 'inventory')
                ON CONFLICT (kind, s3_key, (COALESCE(tenant_id, ''))) WHERE source = 'inventory' DO NOTHING`
    await admin`INSERT INTO storage_purge_outbox (tenant_id, kind, s3_key, source) VALUES (NULL, 'space_icon', ${key}, 'inventory')
                ON CONFLICT (kind, s3_key, (COALESCE(tenant_id, ''))) WHERE source = 'inventory' DO NOTHING`
    const rows = await admin`SELECT id FROM storage_purge_outbox WHERE s3_key = ${key}`
    expect(rows.length).toBe(1) // no duplicate row
    await admin`DELETE FROM storage_purge_outbox WHERE s3_key = ${key}`
  }, 15_000)
})

afterAll(async () => {
  await admin.end()
  await pool.end()
})
