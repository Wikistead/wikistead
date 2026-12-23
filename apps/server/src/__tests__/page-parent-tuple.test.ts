import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, movePage, MAX_PAGE_DEPTH } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
let tenant: Tenant
let db: TenantDb
let spaceId: string

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'parent-tuple-space' })
  spaceId = space.id
})
afterAll(async () => {
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' })
  await db.release()
  await pool.end()
})

// Parents from the page#parent tuples, without the "page:" prefix.
async function parentsOf(pageId: string): Promise<string[]> {
  const { tuples } = await fgaClient.read({ object: `page:${pageId}`, relation: 'parent' })
  return (tuples ?? []).map(({ key }) => key!.user.replace(/^page:/, '')).sort()
}
const mk = (title: string, parentId: string | null = null) =>
  createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title, parentId })

describe('page#parent tuple sync', () => {
  it('createPage writes a page#parent tuple when nested and none at top level', async () => {
    const top = await mk('P-top')
    expect(await parentsOf(top.id)).toEqual([])
    const child = await mk('P-child', top.id)
    expect(await parentsOf(child.id)).toEqual([top.id])
  })

  it('movePage re-points the tuple to the new parent (old removed)', async () => {
    const a = await mk('A')
    const b = await mk('B')
    const child = await mk('child', a.id)
    expect(await parentsOf(child.id)).toEqual([a.id])
    await movePage(db, fgaClient, driver, { pageId: child.id, userId: 'dev-user', parentId: b.id, afterId: null })
    expect(await parentsOf(child.id)).toEqual([b.id]) // the old tuple is removed
  })

  it('movePage to top level removes the parent tuple', async () => {
    const p = await mk('P2')
    const child = await mk('child2', p.id)
    expect(await parentsOf(child.id)).toEqual([p.id])
    await movePage(db, fgaClient, driver, { pageId: child.id, userId: 'dev-user', parentId: null, afterId: null })
    expect(await parentsOf(child.id)).toEqual([])
  })
})

// The depth cap keeps the parent chain within OpenFGA's resolution depth limit.
describe('page depth guard', () => {
  it('createPage allows nesting up to MAX_PAGE_DEPTH and rejects one level beyond', async () => {
    let parent = await mk('d-0') // depth 0
    for (let d = 1; d <= MAX_PAGE_DEPTH; d++) parent = await mk(`d-${d}`, parent.id) // depths 1..MAX
    // A child would be at MAX+1.
    await expect(mk('too-deep', parent.id)).rejects.toMatchObject({ statusCode: 400 })
  }, 30_000)

  it('movePage rejects a move whose relocated subtree would exceed the cap', async () => {
    let deep = await mk('m-0')
    for (let d = 1; d < MAX_PAGE_DEPTH; d++) deep = await mk(`m-${d}`, deep.id) // `deep` at depth MAX-1
    const sub = await mk('sub-root') // depth 0
    const subChild = await mk('sub-child', sub.id) // subtree height 1
    // The deepest node would land at MAX+1.
    await expect(
      movePage(db, fgaClient, driver, { pageId: sub.id, userId: 'dev-user', parentId: deep.id, afterId: null }),
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(await parentsOf(subChild.id)).toEqual([sub.id]) // unchanged
  }, 30_000)
})
