// getStorageUsage sums confirmed attachments and revision bodies per tenant. Covers each source, tenant
// isolation and tenants promoted to their own namespace.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { getStorageUsage } from '../storage-usage.js'
import { namespaceSchema, promoteTenantToNamespace } from '../db/namespace.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()

let ptA: PrivateTenant, ptB: PrivateTenant
let dbA: TenantDb, dbB: TenantDb
let spaceA: string, pageA: string
let spaceB: string, pageB: string

beforeAll(async () => {
  ptA = await privateTenant(admin, 'tstorageusagea')
  ptB = await privateTenant(admin, 'tstorageusageb')
  dbA = await acquireTenantDb({ id: ptA.id, slug: ptA.slug, plan: 'free', isolation: 'logical', seatQuantity: null } as Tenant)
  dbB = await acquireTenantDb({ id: ptB.id, slug: ptB.slug, plan: 'free', isolation: 'logical', seatQuantity: null } as Tenant)
  spaceA = (await createSpace(dbA, fgaClient, { tenantId: ptA.id, userId: 'dev-user', plan: 'free', name: 'su-a' })).id
  pageA = (await createPage(dbA, fgaClient, driver, { tenantId: ptA.id, spaceId: spaceA, userId: 'dev-user', title: 'su-a-page' })).id
  spaceB = (await createSpace(dbB, fgaClient, { tenantId: ptB.id, userId: 'dev-user', plan: 'free', name: 'su-b' })).id
  pageB = (await createPage(dbB, fgaClient, driver, { tenantId: ptB.id, spaceId: spaceB, userId: 'dev-user', title: 'su-b-page' })).id
}, 30_000)

afterAll(async () => {
  await deleteObjectTuples(fgaClient, `page:${pageA}`).catch(() => {})
  await deleteObjectTuples(fgaClient, `page:${pageB}`).catch(() => {})
  await deleteSpace(dbA, fgaClient, driver, { tenantId: ptA.id, spaceId: spaceA, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(dbB, fgaClient, driver, { tenantId: ptB.id, spaceId: spaceB, userId: 'dev-user' }).catch(() => {})
  await dbA.release()
  await dbB.release()
  await ptA.dispose()
  await ptB.dispose()
  await admin.end()
  await pool.end()
}, 30_000)

describe('getStorageUsage', () => {
  it('sums confirmed attachments and revision bodies, ignoring pending attachments', async () => {
    const attId = `su-att-${Date.now().toString(36)}`
    await admin`INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, s3_key, status, size_bytes, confirmed_at)
      VALUES (${attId}, ${ptA.id}, ${pageA}, 'f.png', 'image/png', ${`${ptA.id}/su/${attId}.png`}, 'confirmed', 1000, now())`
    const pendingId = `su-pend-${Date.now().toString(36)}`
    await admin`INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, s3_key, status)
      VALUES (${pendingId}, ${ptA.id}, ${pageA}, 'g.png', 'image/png', ${`${ptA.id}/su/${pendingId}.png`}, 'pending')`
    const revId = `su-rev-${Date.now().toString(36)}`
    await admin`INSERT INTO revisions (id, tenant_id, page_id, ydoc, title, created_by, size_bytes)
      VALUES (${revId}, ${ptA.id}, ${pageA}, ${Buffer.from([1, 2, 3])}, 'su', 'user:dev-user', 2000)`
    try {
      const used = await getStorageUsage(dbA, ptA.id)
      expect(used).toBe(3000) // 1000 (confirmed attachment) + 2000 (revision), and the pending upload is not counted
    } finally {
      await admin`DELETE FROM attachments WHERE id IN (${attId}, ${pendingId})`
      await admin`DELETE FROM revisions WHERE id = ${revId}`
    }
  })

  it('does not count tenant A\'s rows in tenant B\'s total', async () => {
    const before = await getStorageUsage(dbB, ptB.id)
    const attId = `su-iso-${Date.now().toString(36)}`
    await admin`INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, s3_key, status, size_bytes, confirmed_at)
      VALUES (${attId}, ${ptA.id}, ${pageA}, 'iso.png', 'image/png', ${`${ptA.id}/su/${attId}.png`}, 'confirmed', 5000, now())`
    try {
      const afterA = await getStorageUsage(dbA, ptA.id)
      const afterB = await getStorageUsage(dbB, ptB.id)
      expect(afterA).toBeGreaterThanOrEqual(5000)
      expect(afterB).toBe(before) // tenant B is untouched
    } finally {
      await admin`DELETE FROM attachments WHERE id = ${attId}`
    }
  })
})

describe('getStorageUsage + namespace-promoted tenant reach', () => {
  const nsTenantId = `nstest_su_${Date.now().toString(36)}`
  const schema = namespaceSchema(nsTenantId)
  const nsTenant = { id: nsTenantId, slug: nsTenantId, plan: 'free', isolation: 'namespace' as const, seatQuantity: null }
  const nsPageId = `ns-su-page-${Date.now().toString(36)}`

  beforeAll(async () => {
    await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${nsTenantId}, ${nsTenantId}, 'free', 'logical') ON CONFLICT (id) DO NOTHING`
    await promoteTenantToNamespace({ ...nsTenant, isolation: 'logical' as const, seatQuantity: null }, admin) // provisions the schema, flips isolation
    await admin.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      await tx`SELECT set_config('app.tenant_id', ${nsTenantId}, true)`
      await tx.unsafe(
        `INSERT INTO ${schema}.pages (id, tenant_id, space_id, title) VALUES ($1, $2, $3, 'ns-su page')`,
        [nsPageId, nsTenantId, `ns-su-space-${Date.now().toString(36)}`],
      )
    })
  }, 30_000)

  afterAll(async () => {
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${nsTenantId}`.catch(() => {})
  }, 30_000)

  it('sums a namespace tenant\'s own attachments and revisions', async () => {
    const attId = `ns-su-att-${Date.now().toString(36)}`
    const revId = `ns-su-rev-${Date.now().toString(36)}`
    await admin.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      await tx.unsafe(
        `INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, s3_key, status, size_bytes, confirmed_at)
         VALUES ($1, $2, $3, 'ns.png', 'image/png', $4, 'confirmed', 4000, now())`,
        [attId, nsTenantId, nsPageId, `${nsTenantId}/su/${attId}.png`],
      )
      await tx.unsafe(
        `INSERT INTO revisions (id, tenant_id, page_id, ydoc, title, created_by, size_bytes) VALUES ($1, $2, $3, $4, 'ns-su', 'user:dev-user', 6000)`,
        [revId, nsTenantId, nsPageId, Buffer.from([9, 9])],
      )
    })
    try {
      // Not visible to a public-schema read.
      const [seenFromPublic] = await admin`SELECT 1 FROM attachments WHERE id = ${attId}`
      expect(seenFromPublic).toBeUndefined()

      const nsDb = await acquireTenantDb(nsTenant)
      try {
        const used = await getStorageUsage(nsDb, nsTenantId)
        expect(used).toBe(10_000) // 4000 + 6000, read through the namespace schema
      } finally {
        await nsDb.release()
      }
    } finally {
      await admin.begin(async (tx) => {
        await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
        await tx.unsafe(`DELETE FROM attachments WHERE id = $1`, [attId])
        await tx.unsafe(`DELETE FROM revisions WHERE id = $1`, [revId])
      }).catch(() => {})
    }
  }, 20_000)
})
