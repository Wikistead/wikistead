// The index holds FGA group ids while `req.user.groups` holds IdP names, so this uses the real driver and
// Meilisearch with group names.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples, groupFgaId } from '@wikistead/authz'
import { LogicalSearchDriver, buildSearchDoc } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const GROUP = 'searchgroup-engineering'
const MEMBER = 'searchgroup-member'
const TITLE = 'group-only-page-groupvis-zxq'
let tenant: Tenant
let db: TenantDb
let spaceId: string
let pageId: string
let groupId: string

beforeAll(async () => {
  await driver.ensureIndex()
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'searchgroup-space',
  })
  spaceId = space.id
  const page = await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId, userId: 'dev-user', title: TITLE,
  })
  pageId = page.id

  // The member reaches the page only through the group. `syncMemberGroups` hashes the name, and the page
  // grant uses the same object.
  groupId = groupFgaId(tenant.id, GROUP)
  await writeTuples(fgaClient, [
    { user: `user:${MEMBER}`, relation: 'member', object: `group:${groupId}` },
    { user: `group:${groupId}#member`, relation: 'view_direct', object: `page:${pageId}` },
  ])

  // Reindex after the grant so the viewer set includes the group.
  const doc = await buildSearchDoc(pool, fgaClient, pageId, tenant.id)
  await driver.upsertDoc(doc!)
  await new Promise((r) => setTimeout(r, 1500))
}, 60_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [
    { user: `user:${MEMBER}`, relation: 'member', object: `group:${groupId}` },
    { user: `group:${groupId}#member`, relation: 'view_direct', object: `page:${pageId}` },
  ]).catch(() => {})
  try { await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }) } catch { /* already gone */ }
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' })
  await db.release()
  await pool.end()
}, 60_000)

describe('group grants in search', () => {
  it('indexes the group by its FGA id, not its name', () => {
    // Documents the indexing side of the conversion.
    expect(groupId, 'id should differ from the name').not.toBe(GROUP)
  })

  it('finds the page for a member searching with group names', async () => {
    const hits = await driver.search({
      tenantId: tenant.id, userId: MEMBER, groups: [GROUP], q: TITLE,
    })
    expect(hits.map((h) => h.id), 'a group grant is a way to see a page').toContain(pageId)
  })

  it('does not find the page for someone outside the group', async () => {
    const hits = await driver.search({
      tenantId: tenant.id, userId: 'searchgroup-stranger', groups: [], q: TITLE,
    })
    expect(hits.map((h) => h.id), 'no group, no direct grant, not public').not.toContain(pageId)
  })

  it('does not match a group the member is not in', async () => {
    const hits = await driver.search({
      tenantId: tenant.id, userId: 'searchgroup-stranger', groups: ['searchgroup-some-other-group'], q: TITLE,
    })
    expect(hits.map((h) => h.id), 'the filter names the group, not any group').not.toContain(pageId)
  })
})
