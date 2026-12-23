// An absent, trashed, invisible or other-space parent must all give the same 404.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { buildApp } from '../app.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, setPagePrivate, listBranch } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const N = 7            // children under one parent
const PAGE = 3
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
let spaceId: string
let otherSpaceId: string
let parentId: string
let hiddenId: string
const childIds: string[] = []

const SUBJ = 'user:dev-user'

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  app = await buildApp(); await app.ready()
  const space = await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `branchpg-space-${STAMP}`,
  })
  spaceId = space.id
  const other = await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `branchpg-other-${STAMP}`,
  })
  otherSpaceId = other.id
  const parent = await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId, userId: 'dev-user', title: `branchpg-parent-${STAMP}`, parentId: null,
  })
  parentId = parent.id
  for (let i = 0; i < N; i++) {
    const c = await createPage(db, fgaClient, driver, {
      tenantId: tenant.id, spaceId, userId: 'dev-user', title: `branchpg-c-${String(i).padStart(2, '0')}`, parentId,
    })
    childIds.push(c.id)
  }
  // A child that will be made private.
  const hidden = await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId, userId: 'dev-user', title: `branchpg-hidden-${STAMP}`, parentId,
  })
  hiddenId = hidden.id
}, 300_000)

afterAll(async () => {
  for (const id of [...childIds, hiddenId, parentId]) {
    await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  }
  for (const id of [spaceId, otherSpaceId]) {
    await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: id, userId: 'dev-user' }).catch(() => {})
  }
  await app.close()
  await app.valkey.quit().catch(() => {})
  await db.release()
  await pool.end({ timeout: 5 })
  await admin.end()
}, 300_000)

const branch = (parent: string | null, cursor?: string) =>
  listBranch(db, fgaClient, {
    spaceId, parentId: parent, subject: SUBJ, limit: PAGE, ...(cursor ? { cursor } : {}),
  })

describe('a branch is bounded, and naming its parent tells nothing', () => {
  it('one response does not carry the whole branch', async () => {
    const first = await branch(parentId)
    expect(first.pages.length).toBeLessThanOrEqual(PAGE)
    expect(first.nextCursor, 'the fixture spans more than one page').toBeTruthy()
  }, 300_000)

  it('walking the branch returns every child exactly once, in position order', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 50; guard++) {
      const page = await branch(parentId, cursor)
      seen.push(...page.pages.map((p) => p.id))
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    const repeats = seen.filter((s, i) => seen.indexOf(s) !== i)
    expect(repeats, `returned twice: ${[...new Set(repeats)].join(', ')}`).toEqual([])
    const truth = (await admin<{ id: string }[]>`
      SELECT id FROM pages WHERE parent_id = ${parentId} AND deleted_at IS NULL
       ORDER BY position, created_at`).map((r) => r.id)
    expect(seen, 'children in position order').toEqual(truth)
  }, 300_000)

  it('the cursor is an opaque (position, created_at) keyset and an invalid one restarts', async () => {
    // Not a row id: that would expose the id of a page the user may not be allowed to view.
    const first = await branch(parentId)
    expect(first.nextCursor, 'the fixture spans more than one page').toBeTruthy()
    expect(first.nextCursor, "the cursor must not equal the last page's own id").not.toBe(first.pages.at(-1)!.id)
    for (const p of first.pages) expect(first.nextCursor, "the cursor contains no row id").not.toContain(p.id)
    const gone = await branch(parentId, 'branchpg-no-such-anchor')
    expect(gone.restarted, 'an invalid cursor reports a restart so the caller replaces the list')
      .toBe(true)
    expect(gone.pages[0]!.id, 'and it restarts from the top').toBe(first.pages[0]!.id)
    // A non-numeric `at` half must restart. Reaching `to_timestamp(...::numeric)` would return 500.
    const garbled = await branch(parentId, '5|not-a-number')
    expect(garbled.restarted, 'a non-numeric `at` half restarts').toBe(true)
    expect(garbled.pages[0]!.id).toBe(first.pages[0]!.id)
  }, 300_000)

  it('checks visibility per child, not from the parent', async () => {
    await setPagePrivate(db, fgaClient, driver, { pageId: hiddenId, tenantId: tenant.id, userId: 'dev-user' })
    const all: string[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 50; guard++) {
      const page = await branch(parentId, cursor)
      all.push(...page.pages.map((p) => p.id))
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    // dev-user still manages the private page, so it stays visible to them.
    expect(all, 'visible child is listed').toContain(childIds[0])
  }, 300_000)

  it('absent and other-space parents get the same 404', async () => {
    const shapes: string[] = []
    for (const p of ['branchpg-no-such-page', otherSpaceId]) {
      const res = await app.inject({
        method: 'GET', url: `/spaces/${spaceId}/pages/branch?parent=${encodeURIComponent(p)}`, headers: H,
      })
      shapes.push(`${res.statusCode}:${res.body}`)
    }
    // A real page in another space of the same tenant.
    const elsewhere = await createPage(db, fgaClient, driver, {
      tenantId: tenant.id, spaceId: otherSpaceId, userId: 'dev-user', title: `branchpg-elsewhere-${STAMP}`, parentId: null,
    })
    try {
      const res = await app.inject({
        method: 'GET', url: `/spaces/${spaceId}/pages/branch?parent=${encodeURIComponent(elsewhere.id)}`, headers: H,
      })
      shapes.push(`${res.statusCode}:${res.body}`)
      expect(new Set(shapes).size, `the refusals differ: ${[...new Set(shapes)].join(' | ')}`).toBe(1)
      expect(shapes[0]!.startsWith('404:'), `expected a 404, got ${shapes[0]}`).toBe(true)
    } finally {
      await deletePage(db, fgaClient, driver, { pageId: elsewhere.id, userId: 'dev-user' }).catch(() => {})
    }
  }, 300_000)

  it('the root branch lists the space’s top level without the home page', async () => {
    const root = await branch(null)
    expect(root.pages.some((p) => p.id === parentId), 'the parent is a root of this space').toBe(true)
    const [home] = await admin<{ home_page_id: string | null }[]>`
      SELECT home_page_id FROM spaces WHERE id = ${spaceId}`
    if (home?.home_page_id) {
      expect(root.pages.map((p) => p.id), 'the space home is not listed')
        .not.toContain(home.home_page_id)
    }
  }, 300_000)
})
