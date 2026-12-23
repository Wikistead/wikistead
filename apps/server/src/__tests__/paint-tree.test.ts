// The tree's first paint: the root branch plus the path to the open page. An unusable `open` hint
// narrows the answer to the root branch. Failing would reveal which page ids exist.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, paintTree } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SUBJ = 'user:dev-user'

let tenant: Tenant, db: TenantDb
let space: string, other: string
let a: string, b: string, c: string, sibling: string, elsewhere: string, elsewhereChild: string

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  space = (await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `painttree-${STAMP}`,
  })).id
  other = (await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `painttree-other-${STAMP}`,
  })).id
  const mk = async (sp: string, parent: string | null, title: string) => (await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId: sp, userId: 'dev-user', title, parentId: parent,
  })).id
  a = await mk(space, null, `painttree-a-${STAMP}`)          // root
  b = await mk(space, a, `painttree-b-${STAMP}`)             // child
  c = await mk(space, b, `painttree-c-${STAMP}`)             // grandchild: the open page
  sibling = await mk(space, b, `painttree-sib-${STAMP}`)     // c's sibling, which the user must see
  elsewhere = await mk(other, null, `painttree-elsewhere-${STAMP}`)
  // It needs a parent, so that the cross-space case has a branch that could leak.
  elsewhereChild = await mk(other, elsewhere, `painttree-elsewhere-child-${STAMP}`)
}, 300_000)

afterAll(async () => {
  for (const id of [c, sibling, b, a, elsewhereChild, elsewhere]) {
    await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  }
  for (const sp of [space, other]) {
    await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: sp, userId: 'dev-user' }).catch(() => {})
  }
  await db.release(); await pool.end({ timeout: 5 }); await admin.end()
}, 300_000)

const paint = (open?: string) =>
  paintTree(db, fgaClient, { spaceId: space, subject: SUBJ, ...(open ? { open } : {}) })

describe('the first paint carries the path to the open page', () => {
  it('with no hint it is the root branch alone', async () => {
    const { branches } = await paint()
    expect(branches).toHaveLength(1)
    expect(branches[0]!.parentId).toBeNull()
    expect(branches[0]!.pages.map((p) => p.id)).toContain(a)
  }, 300_000)

  it('a deep open page paints every ancestor’s branch, outermost first', async () => {
    const { branches } = await paint(c)
    expect(branches.map((br) => br.parentId), 'root, then a, then b')
      .toEqual([null, a, b])
    // Includes the open page's sibling.
    const last = branches.at(-1)!
    expect(last.pages.map((p) => p.id)).toEqual(expect.arrayContaining([c, sibling]))
  }, 300_000)

  it('the open page’s own children are not painted', async () => {
    // Otherwise the first response would grow with whatever the user has open.
    const { branches } = await paint(b)
    expect(branches.map((br) => br.parentId), 'stops at the open page, does not descend into it')
      .toEqual([null, a])
  }, 300_000)

  it('a hint naming another space narrows the answer and leaks no branch', async () => {
    // The hinted page has a parent in that other space. The ancestor walk must be bound to this space.
    const { branches } = await paint(elsewhereChild)
    expect(branches, 'a page from another space must not widen or break the paint').toHaveLength(1)
    expect(branches[0]!.parentId).toBeNull()
    expect(branches.map((br) => br.parentId), 'a branch from the other space was painted')
      .not.toContain(elsewhere)
  }, 300_000)

  it('a hint naming nothing also narrows the answer', async () => {
    const { branches } = await paint('painttree-no-such-page')
    expect(branches).toHaveLength(1)
    expect(branches[0]!.parentId).toBeNull()
  }, 300_000)

  it('the paint grows with depth, not with the size of the space', async () => {
    const deep = await paint(c)
    const shallow = await paint(a)
    expect(deep.branches.length - shallow.branches.length, 'each level of depth adds exactly one branch')
      .toBe(2)
  }, 300_000)
})
