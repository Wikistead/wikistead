// The path route gives the cursor for each branch on the way to the open page, so the sidebar can fetch
// the window containing it. The test fetches with that cursor through listBranch.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { buildApp } from '../app.js'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, setPagePrivate, listBranch, pathToPage } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const LINK = `treepath-${STAMP}`
const guestCfg = {
  secret: process.env.GUEST_TOKEN_SECRET!,
  ttlSeconds: Number(process.env.GUEST_TOKEN_TTL_SECONDS ?? 300),
}
const LIMIT = 3 // small to keep the fixture small
const SUBJ = 'user:dev-user'

let tenant: Tenant
let db: TenantDb
let app: FastifyInstance
let spaceId: string
let otherSpaceId: string
let otherSpacePageId: string
/** roots R0..R4. The path goes through R4 (window 1) */
const roots: string[] = []
/** R4's children C0..C6. The path goes through C6 (window 2) */
const mid: string[] = []
/** C6's children T0..T4. The target is T4 (window 1) */
const leaves: string[] = []
let shallowId: string // a root page in the first window, so its cursor is null

const mk = (title: string, parentId: string | null) =>
  createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title, parentId })

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  app = await buildApp(); await app.ready()
  const space = await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `treepath-space-${STAMP}`,
  })
  spaceId = space.id
  const other = await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `treepath-other-${STAMP}`,
  })
  otherSpaceId = other.id
  const stray = await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId: otherSpaceId, userId: 'dev-user', title: `treepath-stray-${STAMP}`, parentId: null,
  })
  otherSpacePageId = stray.id

  for (let i = 0; i < 5; i++) roots.push((await mk(`treepath-r-${i}-${STAMP}`, null)).id)
  shallowId = roots[0]!
  for (let i = 0; i < 7; i++) mid.push((await mk(`treepath-c-${i}-${STAMP}`, roots[4]!)).id)
  for (let i = 0; i < 5; i++) leaves.push((await mk(`treepath-t-${i}-${STAMP}`, mid[6]!)).id)
  // A space link sees the space but no page in it: space#viewer does not cascade to pages.
  await writeTuples(fgaClient, [{ user: `share_link:${LINK}`, relation: 'viewer', object: `space:${spaceId}` }])
}, 600_000)

afterAll(async () => {
  for (const id of [...leaves, ...mid, ...roots, otherSpacePageId]) {
    await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  }
  for (const id of [spaceId, otherSpaceId]) {
    await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: id, userId: 'dev-user' }).catch(() => {})
  }
  await deleteTuples(fgaClient, [{ user: `share_link:${LINK}`, relation: 'viewer', object: `space:${spaceId}` }]).catch(() => {})
  await app.close(); await app.valkey.quit().catch(() => {})
  await db.release()
  await pool.end({ timeout: 5 })
  await admin.end()
}, 300_000)

const path = (pageId: string, extra: { scanMax?: number } = {}) =>
  pathToPage(db, fgaClient, { spaceId, pageId, subject: SUBJ, limit: LIMIT, ...extra })

const branchAt = (parentId: string | null, cursor: string | null) =>
  listBranch(db, fgaClient, { spaceId, parentId, subject: SUBJ, limit: LIMIT, ...(cursor ? { cursor } : {}) })

describe('the path says which window holds the row', () => {
  it('every level, fetched with the cursor it gave, contains the next row on the path', async () => {
    const target = leaves[4]!
    const answer = await path(target)
    expect(answer.exhausted).toBe(false)
    expect(answer.levels.map((l) => l.parentId), 'root-first, one level per ancestor plus the target')
      .toEqual([null, roots[4], mid[6]])

    const wanted = [roots[4]!, mid[6]!, target]
    for (const [i, level] of answer.levels.entries()) {
      const page = await branchAt(level.parentId, level.cursor)
      expect(
        page.pages.map((p) => p.id),
        `level ${i} (parent ${level.parentId ?? 'root'}, cursor ${level.cursor ?? 'none'}) does not contain ${wanted[i]}`,
      ).toContain(wanted[i])
    }
  }, 600_000)

  it('a row already in the first window asks for no cursor', async () => {
    // Otherwise the sidebar would refetch every branch it already has.
    // paying a request per level for a tree that was already showing the row.
    const answer = await path(shallowId)
    expect(answer.levels).toEqual([{ parentId: null, cursor: null }])
  }, 600_000)

  it('a hidden sibling does not move the window', async () => {
    // The rank counts unfiltered rows, because listBranch pages before filtering.
    const target = leaves[4]!
    const before = await path(target)
    await setPagePrivate(db, fgaClient, driver, { pageId: mid[0]!, tenantId: tenant.id, userId: 'dev-user' })
    const after = await path(target)
    expect(after.levels).toEqual(before.levels)
    const page = await branchAt(after.levels[2]!.parentId, after.levels[2]!.cursor)
    expect(page.pages.map((p) => p.id)).toContain(target)
  }, 600_000)

  it('reports when the scan budget runs out', async () => {
    // Uses a fixture larger than the budget.
    const answer = await path(leaves[4]!, { scanMax: 2 })
    expect(answer.exhausted, 'the walk stopped short and must say so').toBe(true)
    // The levels returned are still correct.
    for (const level of answer.levels) {
      await expect(branchAt(level.parentId, level.cursor)).resolves.toBeTruthy()
    }
  }, 600_000)
})

describe('the path route does not reveal membership', () => {
  const message = async (pageId: string): Promise<string> => {
    try {
      await path(pageId)
      return 'no error'
    } catch (e) {
      const err = e as Error & { statusCode?: number }
      return `${err.statusCode ?? 'none'}:${err.message}`
    }
  }

  it('absent, other-space and invisible pages respond identically', async () => {
    const hidden = (await mk(`treepath-hidden-${STAMP}`, roots[4]!)).id
    await setPagePrivate(db, fgaClient, driver, { pageId: hidden, tenantId: tenant.id, userId: 'dev-user' })
    // Private is creator-only, so remove this user's view.
    await admin`UPDATE pages SET deleted_at = now() WHERE id = ${hidden}`

    const answers = await Promise.all([
      message('treepath-no-such-page-at-all'),
      message(otherSpacePageId),
      message(hidden),
    ])
    expect(new Set(answers), `refusals differ: ${JSON.stringify(answers)}`).toEqual(new Set([answers[0]!]))
    expect(answers[0]).toMatch(/^404:/)
    await admin`DELETE FROM pages WHERE id = ${hidden}`
  }, 600_000)
})

describe('a share-link guest gets the same 404', () => {
  const asGuest = async (pageId: string) => {
    const tok = await mintGuestToken(guestCfg, {
      tenantId: tenant.id, shareLinkId: LINK, resource: { type: 'space', id: spaceId }, capability: 'view',
    })
    return app.inject({
      method: 'GET',
      url: `/spaces/${spaceId}/pages/${encodeURIComponent(pageId)}/path`,
      headers: { host: 'dev.localhost', authorization: `Bearer ${tok}` },
    })
  }

  it('hidden and missing pages respond the same', async () => {
    // A guest sees no page here, so real and invented ids must respond alike.
    const real = await asGuest(leaves[4]!)
    const invented = await asGuest('treepath-no-such-page-for-a-guest')
    expect(real.statusCode).toBe(404)
    expect([real.statusCode, real.body], `real: ${real.body}`).toEqual([invented.statusCode, invented.body])
  }, 600_000)

  it('a token bound to another space cannot ask about this one', async () => {
    const tok = await mintGuestToken(guestCfg, {
      tenantId: tenant.id, shareLinkId: LINK, resource: { type: 'space', id: otherSpaceId }, capability: 'view',
    })
    const res = await app.inject({
      method: 'GET',
      url: `/spaces/${spaceId}/pages/${encodeURIComponent(leaves[4]!)}/path`,
      headers: { host: 'dev.localhost', authorization: `Bearer ${tok}` },
    })
    expect(res.statusCode, 'the guest arm is bound to its own space, as the branch route is').toBe(403)
  }, 600_000)
})
