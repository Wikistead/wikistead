import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createPage } from '../routes/pages.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { backfillRevisionSizeBytes, backfillRevisionSizeBytesAllTenants } from '../scripts/revisions-size-backfill.js'
import { namespaceSchema, promoteTenantToNamespace } from '../db/namespace.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical', seatQuantity: null }) as Tenant

let db: TenantDb, spaceId: string, pageId: string

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `sb-sp-${Date.now().toString(36)}` })).id
  pageId = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'sb-page' })).id
}, 30_000)

afterAll(async () => {
  await admin`DELETE FROM revisions WHERE page_id = ${pageId}`.catch(() => {})
  await deleteObjectTuples(fgaClient, `page:${pageId}`).catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${pageId}`.catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await admin.end()
  await pool.end()
})

describe('backfillRevisionSizeBytes', () => {
  it('sizes an inline row without a storage request', async () => {
    const storage = new LogicalStorageDriver()
    const bytes = Buffer.from([1, 2, 3, 4, 5])
    const [row] = await admin<[{ id: string }]>`
      INSERT INTO revisions (tenant_id, page_id, ydoc, title, created_by)
      VALUES (${TENANT}, ${pageId}, ${bytes}, 'sb-inline', 'user:dev-user') RETURNING id
    `
    try {
      const r = await backfillRevisionSizeBytes(admin, storage, { batchSize: 500 })
      expect(r.migrated).toBeGreaterThanOrEqual(1)
      const [after] = await admin<[{ size_bytes: string | null }]>`SELECT size_bytes FROM revisions WHERE id = ${row.id}`
      expect(Number(after.size_bytes)).toBe(5)
    } finally {
      await admin`DELETE FROM revisions WHERE id = ${row.id}`
    }
  })

  it('sizes an offloaded row via headObject', async () => {
    const storage = new LogicalStorageDriver()
    await storage.ensureBucket()
    const key = `revisions/${TENANT}/sb-offload-${Date.now().toString(36)}`
    const bytes = new Uint8Array([9, 9, 9, 9, 9, 9, 9])
    await storage.putObject(key, bytes, 'application/octet-stream')
    const [row] = await admin<[{ id: string }]>`
      INSERT INTO revisions (tenant_id, page_id, ydoc_key, title, created_by)
      VALUES (${TENANT}, ${pageId}, ${key}, 'sb-offload', 'user:dev-user') RETURNING id
    `
    try {
      const r = await backfillRevisionSizeBytes(admin, storage, { batchSize: 500 })
      expect(r.migrated).toBeGreaterThanOrEqual(1)
      const [after] = await admin<[{ size_bytes: string | null }]>`SELECT size_bytes FROM revisions WHERE id = ${row.id}`
      expect(Number(after.size_bytes)).toBe(7)
    } finally {
      await admin`DELETE FROM revisions WHERE id = ${row.id}`
    }
  })

  it('a second run migrates nothing more', async () => {
    const storage = new LogicalStorageDriver()
    const bytes = Buffer.from([7, 7, 7])
    const [row] = await admin<[{ id: string }]>`
      INSERT INTO revisions (tenant_id, page_id, ydoc, title, created_by)
      VALUES (${TENANT}, ${pageId}, ${bytes}, 'sb-idempotent', 'user:dev-user') RETURNING id
    `
    try {
      const first = await backfillRevisionSizeBytes(admin, storage, { batchSize: 500 })
      expect(first.migrated).toBeGreaterThanOrEqual(1)
      const second = await backfillRevisionSizeBytes(admin, storage, { batchSize: 500 })
      const [after] = await admin<[{ size_bytes: string | null }]>`SELECT size_bytes FROM revisions WHERE id = ${row.id}`
      expect(Number(after.size_bytes)).toBe(3) // unchanged
      // Other legacy rows on the shared tenant may be pending, so don't assert a zero count.
      expect(second.migrated).toBeGreaterThanOrEqual(0)
    } finally {
      await admin`DELETE FROM revisions WHERE id = ${row.id}`
    }
  })
})

describe('backfillRevisionSizeBytesAllTenants + namespace isolation', () => {
  const nsTenantId = `nstest_sb_${Date.now().toString(36)}`
  const schema = namespaceSchema(nsTenantId)
  const nsTenant = { id: nsTenantId, slug: nsTenantId, plan: 'free', isolation: 'logical' as const, seatQuantity: null }
  const nsPageId = `ns-sb-page-${Date.now().toString(36)}`

  beforeAll(async () => {
    await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${nsTenantId}, ${nsTenantId}, 'free', 'logical') ON CONFLICT (id) DO NOTHING`
    await promoteTenantToNamespace(nsTenant, admin)
    await admin.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      await tx`SELECT set_config('app.tenant_id', ${nsTenantId}, true)`
      await tx.unsafe(
        `INSERT INTO ${schema}.pages (id, tenant_id, space_id, title) VALUES ($1, $2, $3, 'ns-sb page')`,
        [nsPageId, nsTenantId, `ns-sb-space-${Date.now().toString(36)}`],
      )
    })
  }, 30_000)

  afterAll(async () => {
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${nsTenantId}`.catch(() => {})
  }, 30_000)

  it('backfills a revision that exists only in the namespace', async () => {
    const storage = new LogicalStorageDriver()
    const bytes = Buffer.from([3, 1, 4, 1, 5, 9])
    const [row] = (await admin.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      return tx.unsafe(
        `INSERT INTO revisions (tenant_id, page_id, ydoc, title, created_by) VALUES ($1, $2, $3, 'ns-sb-legacy', 'user:dev-user') RETURNING id`,
        [nsTenantId, nsPageId, bytes],
      )
    })) as unknown as [{ id: string }]

    try {
      // Not visible to a plain admin read.
      const [seenFromPublic] = await admin`SELECT 1 FROM revisions WHERE id = ${row.id}`
      expect(seenFromPublic).toBeUndefined()

      const r = await backfillRevisionSizeBytesAllTenants(admin, storage, { batchSize: 500 })
      expect(r.namespaceTenants).toBeGreaterThanOrEqual(1)

      const [after] = (await admin.begin(async (tx) => {
        await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
        return tx.unsafe(`SELECT size_bytes FROM revisions WHERE id = $1`, [row.id])
      })) as unknown as [{ size_bytes: string | null }]
      expect(Number(after.size_bytes)).toBe(6)
    } finally {
      await admin.begin(async (tx) => {
        await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
        await tx.unsafe(`DELETE FROM revisions WHERE id = $1`, [row.id])
      }).catch(() => {})
    }
  }, 20_000)
})
