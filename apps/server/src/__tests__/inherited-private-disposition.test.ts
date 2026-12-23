// Only the root of a private folder holds the `private` marker, so reading stored tuples alone misses its
// descendants.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, checkRelation } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, setPagePrivate } from '../routes/pages.js'
import { pageEventDisposition } from '../page-disposition.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
let tenant: Tenant, db: TenantDb, spaceId: string
let folder: string, child: string, grandchild: string, sibling: string, legacy: string, legacyChild: string, legacyUser: string, legacyUserChild: string

/** Published and linked to its space, so events about it would be delivered. */
async function visible(title: string, parentId?: string): Promise<string> {
  const id = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title, ...(parentId ? { parentId } : {}) })).id
  await admin`UPDATE pages SET published_at = now() WHERE id = ${id}`
  await writeTuples(fgaClient, [{ user: `space:${spaceId}`, relation: 'space', object: `page:${id}` }])
  return id
}

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'inhpriv' })).id
  folder = await visible('inhpriv folder')
  child = await visible('inhpriv child', folder)
  grandchild = await visible('inhpriv grandchild', child)
  sibling = await visible('inhpriv sibling') // not under the folder
  // Older data may hold only the `share_link:*` half of the marker pair, which a `user:` check misses.
  legacy = await visible('inhpriv legacy guest-only marker')
  legacyChild = await visible('inhpriv legacy child', legacy)
  await writeTuples(fgaClient, [{ user: 'share_link:*', relation: 'private', object: `page:${legacy}` }])
  // ...or only the `user:*` half.
  legacyUser = await visible('inhpriv legacy member-only marker')
  legacyUserChild = await visible('inhpriv legacy member-only child', legacyUser)
  await writeTuples(fgaClient, [{ user: 'user:*', relation: 'private', object: `page:${legacyUser}` }])
  await setPagePrivate(db, fgaClient, driver, { pageId: folder, tenantId: tenant.id, userId: 'dev-user' })
}, 180_000)

afterAll(async () => {
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release(); await pool.end(); await admin.end()
}, 120_000)

describe('events about inherited-private pages', () => {
  it('the whole subtree is private at the store', async () => {
    // Confirms the fixture is private for the reason under test.
    for (const [name, id] of [['folder', folder], ['child', child], ['grandchild', grandchild]] as const) {
      expect(await checkRelation(fgaClient, 'user:inhpriv-probe', 'private', { type: 'page', id }), `${name} is private at the store`).toBe(true)
    }
    expect(await checkRelation(fgaClient, 'user:inhpriv-probe', 'private', { type: 'page', id: sibling }), 'the sibling is not').toBe(false)
  }, 60_000)

  it('suppresses descendants of a private folder at every depth', async () => {
    expect(await pageEventDisposition(fgaClient, { pageId: folder }), 'root').toBe('suppress')
    expect(await pageEventDisposition(fgaClient, { pageId: child }), 'child').toBe('suppress')
    expect(await pageEventDisposition(fgaClient, { pageId: grandchild }), 'grandchild').toBe('suppress')
  }, 60_000)

  it('still delivers a page outside the folder', async () => {
    // Over-suppression would stop every webhook and mention email.
    expect(await pageEventDisposition(fgaClient, { pageId: sibling })).toBe('deliver')
  }, 60_000)

  it('suppresses a page holding only the guest marker', async () => {
    // Suppression is on any `private` relation, not only `private@user:*`: a `user:` check returns
    // false here.
    expect(await checkRelation(fgaClient, 'user:inhpriv-probe', 'private', { type: 'page', id: legacy }),
      'a user: check does not see it').toBe(false)
    expect(await pageEventDisposition(fgaClient, { pageId: legacy }), 'found by the store read').toBe('suppress')
  }, 60_000)

  it('suppresses a descendant of a guest-only marked page', async () => {
    // A guest-only marker is invisible to a `user:` check, and the child has no tuple of its own.
    expect(await checkRelation(fgaClient, 'user:inhpriv-probe', 'private', { type: 'page', id: legacyChild }),
      'no user: match').toBe(false)
    expect(await checkRelation(fgaClient, 'share_link:inhpriv-probe', 'private', { type: 'page', id: legacyChild }),
      'share_link: match').toBe(true)
    expect(await pageEventDisposition(fgaClient, { pageId: legacyChild }), 'suppressed').toBe('suppress')
  }, 60_000)

  it('suppresses a member-only marked page and its descendant', async () => {
    // Each wildcard matches only its own type, so both probes are needed.
    expect(await checkRelation(fgaClient, 'share_link:inhpriv-probe', 'private', { type: 'page', id: legacyUserChild }),
      'no share_link: match').toBe(false)
    expect(await pageEventDisposition(fgaClient, { pageId: legacyUser }), 'the root').toBe('suppress')
    expect(await pageEventDisposition(fgaClient, { pageId: legacyUserChild }), 'child').toBe('suppress')
  }, 60_000)

  it('delivers a payload with no pageId', async () => {
    expect(await pageEventDisposition(fgaClient, { actorId: 'user-1' })).toBe('deliver')
  }, 60_000)
})
