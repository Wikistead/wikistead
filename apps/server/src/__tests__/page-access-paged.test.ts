// The page grant list is paged by the store's continuation token. Filtering happens after each read, so
// a page can contain no grants while more follow.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, grantPageAccess, restrictPageAccess, listPageAccess, listAllPageAccess } from '../routes/pages.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
// Members are seated in a shared tenant whose seat count other suites check, so afterAll removes them.
const N = 6
const PAGE = 2
const SUBS = Array.from({ length: N }, (_, i) => `pgaccess-${STAMP}-${String(i).padStart(2, '0')}`)
const RESTRICTED = Array.from({ length: 3 }, (_, i) => `pgaccessx-${STAMP}-${i}`)
const ALL_SUBS = [...SUBS, ...RESTRICTED]

let tenant: Tenant
let db: TenantDb
let spaceId: string
let pageId: string

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `pgaccess-space-${STAMP}`,
  })
  spaceId = space.id
  const page = await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId, userId: 'dev-user', title: `pgaccess-page-${STAMP}`, parentId: null,
  })
  pageId = page.id
  await seatMembers(admin, tenant.id, ALL_SUBS)
  await ensureMembers(tenant.id, ALL_SUBS)
  // Write restrictions before grants on the same object. The list filters them out, so some pages come
  // back with no grants before the walk has seen them all.
  for (const sub of RESTRICTED) {
    await restrictPageAccess(db, fgaClient, driver, {
      pageId, tenantId: tenant.id, userId: 'dev-user', principal: `user:${sub}`, plan: tenant.plan,
    })
  }
  for (const sub of SUBS) {
    await grantPageAccess(db, fgaClient, driver, {
      pageId, tenantId: tenant.id, userId: 'dev-user', grantee: `user:${sub}`, relation: 'view', plan: tenant.plan,
    })
  }
}, 300_000)

afterAll(async () => {
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await deleteTuples(fgaClient, memberTuples(tenant.id, ALL_SUBS)).catch(() => {})
  await unseatMembers(admin, tenant.id, ALL_SUBS).catch(() => {})
  await db.release(); await pool.end(); await admin.end()
}, 300_000)

const mine = (gs: string[]) => gs.filter((g) => g.startsWith(`user:pgaccess-${STAMP}-`))
const ARGS = { pageId: '', tenantId: '', userId: 'dev-user' }

describe('the page access list is bounded by tuple page size', () => {
  it('one read does not carry every grant', async () => {
    const first = await listPageAccess(fgaClient, db, { ...ARGS, pageId, tenantId: tenant.id, pageSize: PAGE })
    expect(first).toHaveProperty('nextCursor')
    expect(first.grants.length, 'one read took more than the page it asked for').toBeLessThanOrEqual(PAGE)
    expect(first.nextCursor, 'the fixture should span more than one page').toBeTruthy()
  }, 300_000)

  it('walking returns every grant exactly once', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 200; guard++) {
      const page = await listPageAccess(fgaClient, db, {
        ...ARGS, pageId, tenantId: tenant.id, pageSize: PAGE, ...(cursor ? { cursor } : {}),
      })
      seen.push(...page.grants.map((g) => g.grantee))
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    const ours = mine(seen)
    const repeats = ours.filter((s, i) => ours.indexOf(s) !== i)
    expect(repeats, `returned twice: ${[...new Set(repeats)].join(', ')}`).toEqual([])
    expect(new Set(ours).size, `walked ${ours.length} and saw ${new Set(ours).size} of ${N}`).toBe(N)
  }, 300_000)

  it('continues past a page that filters to nothing', async () => {
    // With a page size of one, every non-grant tuple produces an empty page.
    let cursor: string | undefined
    let emptyPages = 0
    for (let guard = 0; guard < 400; guard++) {
      const page = await listPageAccess(fgaClient, db, {
        ...ARGS, pageId, tenantId: tenant.id, pageSize: 1, ...(cursor ? { cursor } : {}),
      })
      if (page.grants.length === 0) emptyPages++
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    expect(emptyPages, 'expected at least one empty page')
      .toBeGreaterThan(0)
    const all = mine((await listAllPageAccess(fgaClient, db, { ...ARGS, pageId, tenantId: tenant.id, pageSize: 1 }))
      .map((g) => g.grantee))
    expect(all.length, 'the walker stopped at a page the filters emptied').toBe(N)
  }, 300_000)

  it('the walker returns every grant the pages do', async () => {
    const all = mine((await listAllPageAccess(fgaClient, db, { ...ARGS, pageId, tenantId: tenant.id })).map((g) => g.grantee))
    expect(all.length).toBe(N)
  }, 300_000)
})
