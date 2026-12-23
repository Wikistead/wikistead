// The fixture spaces timestamps a microsecond apart, added in SQL so the driver does not truncate them.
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
import { listRevisions, listAllRevisions } from '../routes/revisions.js'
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
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `revpaged-space-${Date.now().toString(36)}`,
  })
  spaceId = space.id
  const page = await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'revpaged-page', parentId: null,
  })
  pageId = page.id

  // Insert directly since the cursor is under test. `now()` keeps rows within every plan's retention.
  // One base instant, as an epoch numeric, so offsets stay adjacent and keep their microseconds.
  const [{ base }] = await admin<{ base: string }[]>`SELECT extract(epoch from date_trunc('second', now()))::text AS base`
  for (let i = 0; i < N; i++) {
    // Two of the nine share an instant and straddle a page boundary, so a cursor without the `id`
    // tiebreaker would skip one.
    const offset = i === 5 ? 6 : i
    await admin`
      INSERT INTO revisions (tenant_id, page_id, title, ydoc, created_by, created_at)
      VALUES (${tenant.id}, ${pageId}, ${`rev-${String(i).padStart(2, '0')}`}, '\\x00'::bytea, 'user:dev-user',
              to_timestamp(${base}::numeric) + (${offset} || ' microseconds')::interval)`
  }
}, 180_000)

afterAll(async () => {
  await admin`DELETE FROM revisions WHERE page_id = ${pageId}`.catch(() => {})
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  // Release the handle before closing the pool, or `pool.end()` hangs.
  await db.release()
  await pool.end()
  await admin.end()
}, 180_000)

describe('page history pagination', () => {
  it('caps one response at the requested limit', async () => {
    const first = await listRevisions(db, fgaClient, { pageId, userId: 'dev-user', plan: tenant.plan, limit: PAGE })
    expect(first.revisions.length, 'the page is capped at the limit it was asked for').toBe(PAGE)
    expect(first.nextCursor, 'there is a next cursor').toBeTruthy()
  }, 180_000)

  it('walking returns every revision once, newest first', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 20; guard++) {
      const page = await listRevisions(db, fgaClient, { pageId, userId: 'dev-user', plan: tenant.plan, limit: PAGE, ...(cursor ? { cursor } : {}) })
      seen.push(...page.revisions.map((r) => r.title))
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    const repeats = seen.filter((s, i) => seen.indexOf(s) !== i)
    expect(repeats, `the walk returned these twice: ${[...new Set(repeats)].join(', ')}`).toEqual([])
    // Also check for misses, which is how a descending walk fails.
    expect(new Set(seen).size, `walked ${seen.length} rows and saw ${new Set(seen).size} of ${N}`).toBe(N)
    // Compare the order against the table itself.
    const truth = (await admin<{ title: string }[]>`
      SELECT title FROM revisions WHERE page_id = ${pageId} ORDER BY created_at DESC, id DESC`).map((r) => r.title)
    expect(seen, 'the order survives the paging').toEqual(truth)
  }, 180_000)

  it('the cursor keeps microseconds', async () => {
    // A cursor that lost precision would skip rows. Check the fixture really differs below a
    // millisecond.
    const first = await listRevisions(db, fgaClient, { pageId, userId: 'dev-user', plan: tenant.plan, limit: PAGE })
    const at = first.nextCursor!.slice(0, first.nextCursor!.indexOf('|'))
    const lastId = first.revisions.at(-1)!.id
    const [row] = await admin<{ same: boolean }[]>`
      SELECT (SELECT created_at FROM revisions WHERE id = ${lastId}) = to_timestamp(${at}::numeric) AS same`
    expect(row!.same, `the cursor "${at}" does not name the instant it came from`).toBe(true)
    const [distinct] = await admin<{ n: number }[]>`
      SELECT count(DISTINCT created_at)::int AS n FROM revisions WHERE page_id = ${pageId}`
    // N - 1 because one pair shares an instant. Fewer means microseconds were lost on write.
    expect(distinct!.n, 'microseconds were lost on write').toBe(N - 1)
  }, 180_000)

  it('the walker returns the same history as the pages', async () => {
    const all = await listAllRevisions(db, fgaClient, { pageId, userId: 'dev-user', plan: tenant.plan })
    expect(all.length, 'listAllRevisions returns every revision').toBe(N)
  }, 180_000)
})
