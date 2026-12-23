import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'
import {
  fgaClient, writeTuples, deleteTuples, check, checkRelation, filterAuthorized,
  runInAuthzScope, SYSTEM_SCOPE,
  registerAuthzRestrictionEvaluator, resetAuthzRestrictionEvaluator,
} from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage } from '../routes/pages.js'

// A principal's space restriction is ANDed with the authorization result in all three primitives:
// `check` (page reads), `checkRelation` (tree and public walk) and `filterAuthorized` (search, roster).
const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const USER = 'user:restriction-principal'

let tenant: Tenant
let db: TenantDb
let inSpace: string
let outSpace: string
let insidePage: string
let outsidePage: string
let unseenPage: string // inside the allowed space, but the owner cannot view it

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const a = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'restriction-in' })
  const b = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'restriction-out' })
  inSpace = a.id; outSpace = b.id
  insidePage = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId: inSpace, userId: 'dev-user', title: 'inside' })).id
  outsidePage = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId: outSpace, userId: 'dev-user', title: 'outside' })).id
  unseenPage = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId: inSpace, userId: 'dev-user', title: 'unseen' })).id
  // The principal can view one page inside the allowed space and one outside. `unseenPage` is not granted.
  await writeTuples(fgaClient, [
    { user: USER, relation: 'view_direct', object: `page:${insidePage}` },
    { user: USER, relation: 'view_direct', object: `page:${outsidePage}` },
  ])
}, 120_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [
    { user: USER, relation: 'view_direct', object: `page:${insidePage}` },
    { user: USER, relation: 'view_direct', object: `page:${outsidePage}` },
  ]).catch(() => {})
  for (const p of [insidePage, outsidePage, unseenPage]) await deletePage(db, fgaClient, driver, { pageId: p, userId: 'dev-user' }).catch(() => {})
  for (const s of [inSpace, outSpace]) await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: s, userId: 'dev-user' }).catch(() => {})
  await db.release(); await pool.end(); await admin.end()
}, 120_000)

afterEach(() => resetAuthzRestrictionEvaluator())

/** A stand-in for a space-confinement rule: a page is reachable when the space it lives in is on the key's list. */
function registerSpaceEvaluator() {
  registerAuthzRestrictionEvaluator(async (restriction, resource) => {
    if (resource.type === 'space') return restriction.spaces.has(resource.id) ? 'allow' : 'deny'
    if (resource.type !== 'page') return 'allow'
    const [row] = await admin<{ space_id: string }[]>`SELECT space_id FROM pages WHERE id = ${resource.id}`
    if (!row) return 'unresolvable'
    return restriction.spaces.has(row.space_id) ? 'allow' : 'deny'
  })
}

const confined = <T>(spaces: string[], fn: () => Promise<T>) =>
  runInAuthzScope({ restriction: { spaces: new Set(spaces) } }, fn)

describe('a confined principal reaches its spaces and no further', () => {
  it('check() allows inside, denies outside, and allows both when unconfined', async () => {
    registerSpaceEvaluator()
    expect(await confined([inSpace], () => check(fgaClient, USER, 'view', { type: 'page', id: insidePage })),
      'inside the confinement, and the owner may view it').toBe(true)
    expect(await confined([inSpace], () => check(fgaClient, USER, 'view', { type: 'page', id: outsidePage })),
      'denied by the confinement').toBe(false)
    // Unconfined, the same page is reachable, so the denial above came from the restriction.
    expect(await runInAuthzScope(SYSTEM_SCOPE, () => check(fgaClient, USER, 'view', { type: 'page', id: outsidePage })),
      'unconfined it is reachable').toBe(true)
  }, 60_000)

  it('does not grant pages the owner cannot see', async () => {
    registerSpaceEvaluator()
    expect(await confined([inSpace], () => check(fgaClient, USER, 'view', { type: 'page', id: unseenPage })),
      'confinement does not grant anything').toBe(false)
  }, 60_000)

  it('confines checkRelation()', async () => {
    registerSpaceEvaluator()
    expect(await confined([inSpace], () => checkRelation(fgaClient, USER, 'view', { type: 'page', id: insidePage }))).toBe(true)
    expect(await confined([inSpace], () => checkRelation(fgaClient, USER, 'view', { type: 'page', id: outsidePage })),
      'checkRelation is confined').toBe(false)
  }, 60_000)

  it('confines filterAuthorized()', async () => {
    registerSpaceEvaluator()
    const got = await confined([inSpace], () => filterAuthorized(fgaClient, USER, 'view', [insidePage, outsidePage, unseenPage]))
    expect([...got], 'one id survives: viewable and inside').toEqual([insidePage])
  }, 60_000)

  it('denies a space outside the restriction directly', async () => {
    registerSpaceEvaluator()
    expect(await confined([inSpace], () => checkRelation(fgaClient, USER, 'viewer', { type: 'space', id: outSpace }))).toBe(false)
  }, 60_000)
})

describe('unresolvable restrictions are denied', () => {
  it('denies everything when no evaluator is registered', async () => {
    // By default there is no evaluator. Treating that as "no restriction" would widen every
    // restricted key.
    expect(await confined([inSpace], () => check(fgaClient, USER, 'view', { type: 'page', id: insidePage })),
      'restriction stands without an evaluator').toBe(false)
  }, 60_000)

  it('denies a resource the evaluator cannot place', async () => {
    registerSpaceEvaluator()
    const ghost = '00000000-0000-4000-8000-00000000dead'
    expect(await confined([inSpace], () => check(fgaClient, USER, 'view', { type: 'page', id: ghost })),
      'unresolvable is denied').toBe(false)
  }, 60_000)

  it('allows normally when no restriction is in scope', async () => {
    expect(await runInAuthzScope(SYSTEM_SCOPE, () => check(fgaClient, USER, 'view', { type: 'page', id: insidePage }))).toBe(true)
  }, 60_000)
})
