// Most `user:*` tuples on pages are public grants, and the narrowed read must still find the trashed marker.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples, readUserTuplesByType } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const STAMP = Date.now().toString(36)
let tenant: Tenant
let db: TenantDb
let spaceId: string
let publicPage: string
let trashedPage: string

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `trashread-${STAMP}`,
  })).id
  publicPage = (await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId, userId: 'dev-user', title: `trashread-public-${STAMP}`,
  })).id
  trashedPage = (await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId, userId: 'dev-user', title: `trashread-trashed-${STAMP}`,
  })).id
  // Both wildcard tuples a page can carry.
  await writeTuples(fgaClient, [
    { user: 'user:*', relation: 'view_base', object: `page:${publicPage}` },
    { user: 'user:*', relation: 'trashed', object: `page:${trashedPage}` },
  ])
}, 300_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [
    { user: 'user:*', relation: 'view_base', object: `page:${publicPage}` },
    { user: 'user:*', relation: 'trashed', object: `page:${trashedPage}` },
  ]).catch(() => {})
  for (const id of [publicPage, trashedPage]) {
    await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  }
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end({ timeout: 5 })
}, 300_000)

describe('narrowed trash read', () => {
  // Only the narrow read is used because comparing with a full read would be too slow for every run.
  it('includes the trash marker', async () => {
    const narrow = await readUserTuplesByType(fgaClient, 'user:*', 'page:', 'trashed')
    expect(narrow.map((t) => t.object)).toContain(`page:${trashedPage}`)
  }, 300_000)

  it('excludes the public grant', async () => {
    // Public grants must be excluded by the read itself.
    const narrow = await readUserTuplesByType(fgaClient, 'user:*', 'page:', 'trashed')
    expect(narrow.map((t) => t.object)).not.toContain(`page:${publicPage}`)
    expect(narrow.every((t) => t.relation === 'trashed'), 'every tuple it returned is the relation asked for').toBe(true)
  }, 300_000)
})
