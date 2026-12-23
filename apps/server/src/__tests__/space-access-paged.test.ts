// Filters run after each read, so a page can be empty while more follow.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, deleteTuples, writeTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace, grantSpaceAccess, listSpaceAccess, listAllSpaceAccess } from '../routes/spaces.js'
import { createShareLink } from '../routes/share-links.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
// `seatMembers` writes `members` rows that seat-cap suites count, so the fixture is small and afterAll
// removes every seat.
const N = 6
const PAGE = 2
const SUBS = Array.from({ length: N }, (_, i) => `accesspaged-${STAMP}-${String(i).padStart(2, '0')}`)

let tenant: Tenant
let db: TenantDb
let spaceId: string

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `accesspaged-space-${STAMP}`,
  })
  spaceId = space.id
  // Tuples the filters drop, written first: share-link grantees are filtered out, producing empty pages.
  for (let i = 0; i < 3; i++) {
    await createShareLink(db, fgaClient, {
      tenantId: tenant.id, plan: tenant.plan, userId: 'dev-user',
      resource: { type: 'space', id: spaceId }, capability: 'view', expiresInSeconds: null,
    })
  }
  await seatMembers(admin, tenant.id, SUBS)
  await ensureMembers(tenant.id, SUBS)
  for (const sub of SUBS) {
    await grantSpaceAccess(db, fgaClient, driver, {
      spaceId, tenantId: tenant.id, userId: 'dev-user', grantee: `user:${sub}`, capability: 'view', plan: tenant.plan,
    })
  }
}, 300_000)

afterAll(async () => {
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await deleteTuples(fgaClient, memberTuples(tenant.id, SUBS)).catch(() => {})
  await unseatMembers(admin, tenant.id, SUBS).catch(() => {})
  await db.release(); await pool.end(); await admin.end()
}, 300_000)

const mine = (gs: string[]) => gs.filter((g) => g.startsWith(`user:accesspaged-${STAMP}-`))
const ARGS = () => ({ spaceId, tenantId: tenant.id, userId: 'dev-user' })

describe('space roster paging', () => {
  it('does not return the whole roster in one read', async () => {
    const first = await listSpaceAccess(fgaClient, db, { ...ARGS(), pageSize: PAGE })
    expect(first).toHaveProperty('nextCursor')
    expect(first.grants.length, 'page size exceeded').toBeLessThanOrEqual(PAGE)
    expect(first.nextCursor, 'fixture should span more than one page').toBeTruthy()
  }, 300_000)

  it('returns every grant exactly once', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 200; guard++) {
      const page = await listSpaceAccess(fgaClient, db, { ...ARGS(), pageSize: PAGE, ...(cursor ? { cursor } : {}) })
      seen.push(...page.grants.map((g) => g.grantee))
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    const ours = mine(seen)
    const repeats = ours.filter((s, i) => ours.indexOf(s) !== i)
    expect(repeats, `returned twice: ${[...new Set(repeats)].join(', ')}`).toEqual([])
    expect(new Set(ours).size, `walked ${ours.length} and saw ${new Set(ours).size} of ${N}`).toBe(N)
  }, 300_000)

  it('continues past a page the filters empty', async () => {
    let cursor: string | undefined
    let emptyPages = 0
    for (let guard = 0; guard < 400; guard++) {
      const page = await listSpaceAccess(fgaClient, db, { ...ARGS(), pageSize: 1, ...(cursor ? { cursor } : {}) })
      if (page.grants.length === 0) emptyPages++
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    expect(emptyPages, 'expected at least one empty page')
      .toBeGreaterThan(0)
    const all = mine((await listAllSpaceAccess(fgaClient, db, { ...ARGS(), pageSize: 1 })).map((g) => g.grantee))
    expect(all.length, 'all grants should be returned').toBe(N)
  }, 300_000)

  it('keeps per-row signals across pages', async () => {
    // `revocable` is computed per row and must not depend on which page the row is on.
    const all = (await listAllSpaceAccess(fgaClient, db, { ...ARGS(), pageSize: PAGE }))
      .filter((g) => g.grantee.startsWith(`user:accesspaged-${STAMP}-`))
    expect(all.length).toBe(N)
    expect(all.every((g) => typeof g.revocable === 'boolean'), 'a row lost its revocable signal').toBe(true)
  }, 300_000)
})
