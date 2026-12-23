// The per-page restriction list is paged on FGA's continuation token. The relation filter runs
// after the read, so an empty page does not mean the end.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, readObjectTuplesPage } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, restrictPageAccess, listPageRestrictions, listAllPageRestrictions } from '../routes/pages.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import { deleteTuples } from '@wikistead/authz'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
// Keep the fixture small: seats left by a killed run affect the seat-cap suites in this shared
// tenant. afterAll removes them.
const N = 6
// Use small pages so that paging happens with a small fixture.
const PAGE = 2
const SUBS = Array.from({ length: N }, (_, i) => `restrpaged-${STAMP}-${String(i).padStart(2, '0')}`)

let tenant: Tenant
let db: TenantDb
let spaceId: string
let pageId: string

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `restrpaged-space-${STAMP}`,
  })
  spaceId = space.id
  const page = await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId, userId: 'dev-user', title: `restrpaged-page-${STAMP}`, parentId: null,
  })
  pageId = page.id
  await seatMembers(admin, tenant.id, SUBS)
  await ensureMembers(tenant.id, SUBS)
  for (const sub of SUBS) {
    await restrictPageAccess(db, fgaClient, driver, {
      pageId, tenantId: tenant.id, userId: 'dev-user', principal: `user:${sub}`, plan: tenant.plan,
    })
  }
}, 300_000)

afterAll(async () => {
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await deleteTuples(fgaClient, memberTuples(tenant.id, SUBS)).catch(() => {})
  await unseatMembers(admin, tenant.id, SUBS).catch(() => {})
  await db.release(); await pool.end(); await admin.end()
}, 300_000)

const mine = (ps: string[]) => ps.filter((p) => p.startsWith(`user:restrpaged-${STAMP}-`))

describe('the page restriction list is paged', () => {
  it('returns a cursor when there is more', async () => {
    const first = await listPageRestrictions(db, fgaClient, { pageId, userId: 'dev-user', pageSize: PAGE })
    expect(first, 'the route returns a page object').toHaveProperty('nextCursor')
    expect(Array.isArray(first.restrictions)).toBe(true)
    expect(first.restrictions.length, 'one read took more than the page it asked for').toBeLessThanOrEqual(PAGE)
    expect(first.nextCursor, 'the fixture fits in one page').toBeTruthy()
  }, 300_000)

  it('walking returns every restriction exactly once', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 100; guard++) {
      const page = await listPageRestrictions(db, fgaClient, { pageId, userId: 'dev-user', pageSize: PAGE, ...(cursor ? { cursor } : {}) })
      seen.push(...page.restrictions.map((r) => r.principal))
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    const ours = mine(seen)
    const repeats = ours.filter((s, i) => ours.indexOf(s) !== i)
    expect(repeats, `returned twice: ${[...new Set(repeats)].join(', ')}`).toEqual([])
    expect(new Set(ours).size, `walked ${ours.length} and saw ${new Set(ours).size} of ${N}`).toBe(N)
  }, 300_000)

  it('the walker returns every restriction', async () => {
    const all = mine((await listAllPageRestrictions(db, fgaClient, { pageId, userId: 'dev-user' })).map((r) => r.principal))
    expect(all.length).toBe(N)
  }, 300_000)

  it('an empty page does not end the walk', async () => {
    // The relation filter can empty a page, since a page object also carries grants and markers.
    // A page size of one forces that.
    let cursor: string | undefined
    let emptyPages = 0
    for (let guard = 0; guard < 400; guard++) {
      const page = await listPageRestrictions(db, fgaClient, {
        pageId, userId: 'dev-user', pageSize: 1, ...(cursor ? { cursor } : {}),
      })
      if (page.restrictions.length === 0) emptyPages++
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    expect(emptyPages, 'expected at least one empty page')
      .toBeGreaterThan(0)

    // Check the shipped walker.
    const all = mine((await listAllPageRestrictions(db, fgaClient, { pageId, userId: 'dev-user', pageSize: 1 }))
      .map((r) => r.principal))
    expect(all.length, 'the walker stopped at an empty page').toBe(N)
  }, 300_000)
})
