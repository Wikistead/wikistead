// A cursor that lost precision would skip a link and leave it unrevokable, hence the tie on a page boundary.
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
import { createShareLink, listShareLinks, listAllShareLinks } from '../routes/share-links.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const N = 9
const PAGE = 3

let tenant: Tenant
let db: TenantDb
let spaceId: string
let pageId: string

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `linkspaged-space-${Date.now().toString(36)}`,
  })
  spaceId = space.id
  const page = await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'linkspaged-page', parentId: null,
  })
  pageId = page.id

  for (let i = 0; i < N; i++) {
    await createShareLink(db, fgaClient, {
      tenantId: tenant.id, plan: tenant.plan, userId: 'dev-user',
      resource: { type: 'page', id: pageId }, capability: 'view', expiresInSeconds: null,
    })
  }
  // Timestamps a microsecond apart, with one tied pair at positions 3 and 4 (the boundary for PAGE = 3)
  // when descending. Offsets are added in SQL because a string timestamp loses microseconds in the driver.
  const ids = (await admin<{ id: string }[]>`
    SELECT id FROM share_links WHERE resource_id = ${pageId} ORDER BY id`).map((r) => r.id)
  // One base instant for every row: evaluating `to_timestamp` per statement can cross a second and
  // break the microsecond offsets. Kept as an epoch numeric because the driver drops microseconds.
  const [{ base }] = await admin<{ base: string }[]>`SELECT extract(epoch from date_trunc('second', now()))::text AS base`
  for (const [i, id] of ids.entries()) {
    const offset = i === 5 ? 6 : i
    await admin`
      UPDATE share_links
         SET created_at = to_timestamp(${base}::numeric) + (${offset} || ' microseconds')::interval
       WHERE id = ${id}`
  }
}, 300_000)

afterAll(async () => {
  await admin`DELETE FROM share_links WHERE resource_id = ${pageId}`.catch(() => {})
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end()
  await admin.end()
}, 300_000)

const list = (cursor?: string) =>
  listShareLinks(db, fgaClient, {
    resource: { type: 'page', id: pageId }, userId: 'dev-user', limit: PAGE, ...(cursor ? { cursor } : {}),
  })

describe('share-link list paging', () => {
  it('does not return every link in one response', async () => {
    const first = await list()
    expect(first.links.length, 'page should be capped at the limit').toBe(PAGE)
    expect(first.nextCursor, 'cursor expected').toBeTruthy()
  }, 300_000)

  it('returns every link exactly once, newest first', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 20; guard++) {
      const page = await list(cursor)
      seen.push(...page.links.map((l) => l.id))
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    const repeats = seen.filter((s, i) => seen.indexOf(s) !== i)
    expect(repeats, `returned twice: ${[...new Set(repeats)].join(', ')}`).toEqual([])
    expect(new Set(seen).size, `walked ${seen.length} rows and saw ${new Set(seen).size} of ${N}`).toBe(N)
    const truth = (await admin<{ id: string }[]>`
      SELECT id FROM share_links WHERE resource_id = ${pageId} AND revoked_at IS NULL
       ORDER BY created_at DESC, id DESC`).map((r) => r.id)
    expect(seen, 'order should be preserved').toEqual(truth)
  }, 300_000)

  it('keeps microseconds in the cursor timestamp', async () => {
    const first = await list()
    const at = first.nextCursor!.slice(0, first.nextCursor!.indexOf('|'))
    const lastId = first.links.at(-1)!.id
    const [row] = await admin<{ same: boolean }[]>`
      SELECT (SELECT created_at FROM share_links WHERE id = ${lastId}) = to_timestamp(${at}::numeric) AS same`
    expect(row!.same, `cursor "${at}" should match its row's timestamp`).toBe(true)
    const [distinct] = await admin<{ n: number }[]>`
      SELECT count(DISTINCT created_at)::int AS n FROM share_links WHERE resource_id = ${pageId}`
    // N - 1 because one pair ties. Fewer means microseconds were lost on write.
    expect(distinct!.n, 'distinct timestamps').toBe(N - 1)
  }, 300_000)

  it('pages the space route with the same query', async () => {
    // Both routes use `listShareLinks`. This catches a future split leaving one unbounded.
    const space = await listShareLinks(db, fgaClient, {
      resource: { type: 'space', id: spaceId }, userId: 'dev-user', limit: PAGE,
    })
    expect(space).toHaveProperty('nextCursor')
    expect(Array.isArray(space.links), 'the space route answers with a page, not a bare array').toBe(true)
  }, 300_000)

  it('returns every link through the walker', async () => {
    const all = await listAllShareLinks(db, fgaClient, { resource: { type: 'page', id: pageId }, userId: 'dev-user' })
    expect(all.length).toBe(N)
  }, 300_000)
})
