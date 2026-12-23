// The MCP `list_pages` tool lists a space flat, bounded with a cursor, and says when there is more
// so a model does not treat unseen pages as absent.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, listPagesFlat } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const N = 9
const PAGE = 3
const SUBJ = 'user:dev-user'

let tenant: Tenant, db: TenantDb
let space: string
const ids: string[] = []

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  space = (await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `flatpg-${STAMP}`,
  })).id
  // A mix of roots and children.
  let parent: string | null = null
  for (let i = 0; i < N; i++) {
    const id: string = (await createPage(db, fgaClient, driver, {
      tenantId: tenant.id, spaceId: space, userId: 'dev-user',
      title: `flatpg-${String(i).padStart(2, '0')}`, parentId: i % 3 === 0 ? null : parent,
    })).id
    if (i % 3 === 0) parent = id
    ids.push(id)
  }
}, 300_000)

afterAll(async () => {
  for (const id of [...ids].reverse()) {
    await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  }
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: space, userId: 'dev-user' }).catch(() => {})
  await db.release(); await pool.end({ timeout: 5 }); await admin.end()
}, 300_000)

const flat = (cursor?: string) =>
  listPagesFlat(db, fgaClient, { spaceId: space, subject: SUBJ, limit: PAGE, ...(cursor ? { cursor } : {}) })

describe('flat page listing bounds', () => {
  it('one response does not carry the whole space', async () => {
    const first = await flat()
    expect(first.pages.length).toBe(PAGE)
    expect(first.nextCursor, 'the fixture must exceed one page').toBeTruthy()
  }, 300_000)

  it('says when there are more pages', async () => {
    // Without a marker a model would assume these are all the pages.
    const first = await flat()
    expect(first.nextCursor, 'the fixture must exceed one page').toBeTruthy()
    // The cursor is an opaque (position, created_at) keyset and must not expose any page id.
    expect(first.nextCursor, "the cursor must not equal the last page's own id").not.toBe(first.pages.at(-1)!.id)
    for (const p of first.pages) expect(first.nextCursor, "the cursor must not contain any row's id").not.toContain(p.id)
    // Follow cursors to the end. The final page has none.
    let cursor: string | undefined
    let page = first
    for (let guard = 0; guard < 50 && page.nextCursor; guard++) {
      cursor = page.nextCursor
      page = await flat(cursor)
    }
    expect(page.nextCursor, 'no cursor on the final page').toBeNull()
  }, 300_000)

  it('walking returns every page exactly once, across branches', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 50; guard++) {
      const page = await flat(cursor)
      seen.push(...page.pages.map((p) => p.id))
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    const repeats = seen.filter((s, i) => seen.indexOf(s) !== i)
    expect(repeats, `returned twice: ${[...new Set(repeats)].join(', ')}`).toEqual([])
    const truth = (await admin<{ id: string }[]>`
      SELECT p.id FROM pages p JOIN spaces s ON s.id = p.space_id
       WHERE p.space_id = ${space} AND p.deleted_at IS NULL
         AND (s.home_page_id IS NULL OR p.id != s.home_page_id)
       ORDER BY p.position, p.created_at`).map((r) => r.id)
    expect(seen, 'order differs from the space order').toEqual(truth)
  }, 300_000)

  it('lists roots and children alike', async () => {
    // Paging must not become per-branch.
    const all: string[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 50; guard++) {
      const page = await flat(cursor)
      all.push(...page.pages.map((p) => p.id))
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    const kinds = await admin<{ id: string; parent_id: string | null }[]>`
      SELECT id, parent_id FROM pages WHERE space_id = ${space} AND deleted_at IS NULL`
    expect(kinds.some((k) => k.parent_id === null), 'the fixture has no roots').toBe(true)
    expect(kinds.some((k) => k.parent_id !== null), 'the fixture has no children').toBe(true)
    for (const k of kinds) expect(all, `${k.id} is missing from the flat listing`).toContain(k.id)
  }, 300_000)
})
