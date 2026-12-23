import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage } from '../routes/pages.js'
import { listAllRevisions } from '../routes/revisions.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const OTHER = 'tenant_acme'
const MEMBER = 'revauthor-member'
const FOREIGN = 'revauthor-foreign'

let tenant: Tenant
let db: TenantDb
let spaceId: string
let pageId: string

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'revauthor-space' })
  spaceId = space.id
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'revauthor' })
  pageId = p.id
  await admin`INSERT INTO members (tenant_id, sub, email, role, display_name, display_name_override, avatar_image_key) VALUES
    (${TENANT}, ${MEMBER}, ${MEMBER + '@e2e.test'}, 'member', 'IdP R', 'Member 486r', 'avatars/r.png'),
    (${OTHER}, ${FOREIGN}, ${FOREIGN + '@e2e.test'}, 'member', 'Foreign IdP', 'Foreign 486r', NULL)
    ON CONFLICT DO NOTHING`
  // created_by is the FGA principal `user:<sub>` (or guest:/anon:).
  await admin`INSERT INTO revisions (tenant_id, page_id, ydoc_key, title, created_by) VALUES
    (${TENANT}, ${pageId}, 'revauthor-k1', 'by member',  ${'user:' + MEMBER}),
    (${TENANT}, ${pageId}, 'revauthor-k2', 'by foreign', ${'user:' + FOREIGN}),
    (${TENANT}, ${pageId}, 'revauthor-k3', 'by guest',   'guest:abc-123')`
}, 40_000)

afterAll(async () => {
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {}) // cascades revisions
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await admin`DELETE FROM members WHERE sub LIKE 'revauthor-%'`.catch(() => {})
  await db.release()
  await pool.end().catch(() => {})
  await admin.end().catch(() => {})
}, 40_000)

describe('listRevisions author identity', () => {
  it('resolves member names and returns null for others', async () => {
    const revs = await listAllRevisions(db, fgaClient, { pageId, userId: 'dev-user', plan: tenant.plan })
    const byTitle = (t: string) => revs.find((r) => r.title === t)!
    expect(byTitle('by member').createdByName).toBe('Member 486r')
    expect(byTitle('by member').createdByHasAvatar).toBe(true)
    expect(byTitle('by foreign').createdByName).toBeNull() // cross-tenant: hidden by RLS
    expect(byTitle('by guest').createdByName).toBeNull()   // guest sub dropped
    const json = JSON.stringify(revs)
    expect(json).not.toContain('@e2e.test')
    expect(json).not.toContain('Foreign')
  })
})
