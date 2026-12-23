// Authorization filtering can leave a page empty, so the cursor comes from the last SQL row. `id` is in
// the ORDER BY because spaces created in one transaction share `created_at`.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'
import { listSpaces, listAllSpaces, createSpace, deleteSpace, SPACES_PAGE_LIMIT } from '../routes/spaces.js'
import { encryptCursorId } from '../routes/opaque-cursor-id.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb
const made: string[] = []

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(T))
  // rows are inserted directly into `spaces`, so clean up leftovers from a previous failed run
  await admin`DELETE FROM spaces WHERE tenant_id = ${T} AND id LIKE 'spacespaged-%'`.catch(() => {})
}, 180_000)

afterAll(async () => {
  for (const id of made) await deleteSpace(db, app.fga, app.searchDriver, { tenantId: T, spaceId: id, userId: OWNER }).catch(() => {})
  await admin`DELETE FROM spaces WHERE tenant_id = ${T} AND id = ANY(${made})`.catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 180_000)

describe('paged space listing', () => {
  it('returns at most the limit and a cursor when more remain', async () => {
    // Create enough spaces so the test does not depend on how many the dev tenant already has.
    for (let i = 0; i < 3; i++) {
      const sp = await createSpace(db, app.fga, { tenantId: T, plan: 'business', userId: OWNER, name: `spacespaged-premise-${i}-${STAMP}` })
      made.push(sp.id)
    }
    const first = await listSpaces(db, app.fga, OWNER, T, { limit: 2 })
    expect(first.spaces.length, 'more than the limit').toBeLessThanOrEqual(2)
    const all = await listAllSpaces(db, app.fga, OWNER, T)
    expect(all.length, 'expected more than two spaces').toBeGreaterThan(2)
    expect(first.nextCursor, 'cursor expected').not.toBeNull()
  }, 180_000)

  it('visits every space exactly once', async () => {
    const seen: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const page = await listSpaces(db, app.fga, OWNER, T, { limit: 3, cursor: cursor ?? undefined })
      seen.push(...page.spaces.map((s) => s.id))
      cursor = page.nextCursor
      pages++
      expect(pages, 'walk did not terminate').toBeLessThan(500)
    } while (cursor)
    const oneShot = await listAllSpaces(db, app.fga, OWNER, T)
    expect(new Set(seen).size, 'no space is repeated across pages').toBe(seen.length)
    expect(seen.sort(), 'and the walk sees exactly what the helper does').toEqual(oneShot.map((s) => s.id).sort())
  }, 180_000)

  it('returns a cursor for a page with no visible rows', async () => {
    // Three rows with a page size of two, so there is something after the page.
    const at = new Date()
    const ids = [`spacespaged-inv1-${STAMP}`, `spacespaged-inv2-${STAMP}`, `spacespaged-inv3-${STAMP}`]
    for (const id of ids) {
      // Rows without FGA tuples, so nobody can see them.
      await admin`INSERT INTO spaces (id, tenant_id, name, created_at) VALUES (${id}, ${T}, ${id}, ${at})`
      made.push(id)
    }
    // Resume just before them. The cursor's second field must be a real `encryptCursorId` token: an
    // invalid one restarts the walk from the top.
    const before = ((at.getTime() - 1) / 1000).toFixed(6)
    const page = await listSpaces(db, app.fga, OWNER, T, { limit: 2, cursor: `${before}|${encryptCursorId('', T)}` })

    expect(page.spaces, 'no visible spaces expected').toEqual([])
    expect(page.nextCursor, 'cursor expected').not.toBeNull()
  }, 180_000)

  it('orders by id as a tiebreaker for identical timestamps', async () => {
    // Uses the real listing so removing `s.id` from the route's ORDER BY fails here. Spaces are created
    // with `createSpace` (so they are visible) and then given the same `created_at`.
    const three = []
    for (const n of ['t1', 't2', 't3']) {
      const sp = await createSpace(db, app.fga, { tenantId: T, plan: 'business', userId: OWNER, name: `spacespaged-${n}-${STAMP}` })
      made.push(sp.id); three.push(sp.id)
    }
    const at = new Date()
    await admin`UPDATE spaces SET created_at = ${at} WHERE tenant_id = ${T} AND id = ANY(${three})`

    const seen: string[] = []
    let cursor: string | null = null
    let guard = 0
    do {
      const page = await listSpaces(db, app.fga, OWNER, T, { limit: 1, cursor: cursor ?? undefined })
      seen.push(...page.spaces.map((sp) => sp.id))
      cursor = page.nextCursor
      expect(guard++, 'walk did not terminate').toBeLessThan(1000)
    } while (cursor)

    const hits = three.map((id) => seen.filter((x) => x === id).length)
    expect(hits, 'each space should be visited once').toEqual([1, 1, 1])
  }, 300_000)

  it('returns the paged shape from the route', async () => {
    const res = await app.inject({
      method: 'GET', url: '/spaces?limit=1',
      headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' },
    })
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json<{ spaces: unknown[]; nextCursor: string | null }>()
    expect(Array.isArray(body.spaces), 'the spaces ride under a key, not as the whole body').toBe(true)
    expect(body.spaces.length).toBeLessThanOrEqual(1)
    expect(body).toHaveProperty('nextCursor')
  }, 180_000)

  it('uses a named default page size', () => {
    // The listing is bounded by this constant.
    expect(SPACES_PAGE_LIMIT).toBeGreaterThan(0)
    expect(SPACES_PAGE_LIMIT).toBeLessThanOrEqual(200)
  })
})
