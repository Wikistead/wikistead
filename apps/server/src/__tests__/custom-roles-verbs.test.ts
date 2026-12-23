import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { fgaClient, check, writeTuples, deleteTuples } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { buildSearchDoc } from '../search/doc-builder.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, grantPageAccess, revokePageAccess } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()

let tenant: Tenant
let db: TenantDb
let spaceId: string
let pageId: string // published page in the space
const P = (id: string) => ({ type: 'page' as const, id })
const pageTuple = (user: string, relation: string, id: string) => ({ user, relation, object: `page:${id}` })

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'crverbs' })).id
  pageId = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'verbs' })).id
  // Publish-shape tuples (space link + published pair) so space inheritance and cascade paths exist.
  await writeTuples(fgaClient, [
    { user: `space:${spaceId}`, relation: 'space', object: `page:${pageId}` },
    pageTuple('user:*', 'published', pageId),
    pageTuple('share_link:*', 'published', pageId),
  ])
}, 60_000)

afterAll(async () => {
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end()
}, 60_000)

describe('publish for existing edit holders', () => {
  it('edit holders can publish and gain no admin verbs', async () => {
    const editor = 'user:crverbs-editor'
    const linkGuest = 'share_link:crverbs-elink'
    const tuples = [
      pageTuple(editor, 'edit_direct', pageId),
      pageTuple(linkGuest, 'edit_direct', pageId),
    ]
    await writeTuples(fgaClient, tuples)
    try {
      // publish is fed by edit_live.
      expect(await check(fgaClient, editor, 'publish', P(pageId))).toBe(true)
      expect(await check(fgaClient, linkGuest, 'publish', P(pageId))).toBe(true)
      // manage implies all four, without tuple migration.
      for (const verb of ['delete', 'share', 'settings', 'publish'] as const) {
        expect(await check(fgaClient, 'user:dev-user', verb, P(pageId)), verb).toBe(true)
      }
      // edit never implied delete, share or settings.
      expect(await check(fgaClient, editor, 'edit', P(pageId))).toBe(true)
      expect(await check(fgaClient, editor, 'view', P(pageId))).toBe(true)
      expect(await check(fgaClient, editor, 'manage', P(pageId))).toBe(false)
      for (const verb of ['delete', 'share', 'settings'] as const) {
        expect(await check(fgaClient, editor, verb, P(pageId)), verb).toBe(false)
      }
    } finally {
      await deleteTuples(fgaClient, tuples)
    }
  })
})

describe('the split verbs stand alone', () => {
  it("a delete grant confers only delete and view", async () => {
    const u = 'user:crverbs-deleter'
    await grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user', grantee: u, relation: 'delete' })
    try {
      expect(await check(fgaClient, u, 'delete', P(pageId))).toBe(true)
      expect(await check(fgaClient, u, 'view', P(pageId))).toBe(true)
      for (const verb of ['edit', 'manage', 'share', 'settings', 'publish', 'comment'] as const) {
        expect(await check(fgaClient, u, verb, P(pageId)), verb).toBe(false)
      }
    } finally {
      await revokePageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user', grantee: u, relation: 'delete' })
      expect(await check(fgaClient, u, 'delete', P(pageId))).toBe(false)
    }
  })

  it('a space sharer reaches published pages, not private ones or draft children', async () => {
    const u = 'user:crverbs-sharer'
    const spaceTuple = { user: u, relation: 'sharer', object: `space:${spaceId}` }
    await writeTuples(fgaClient, [spaceTuple])
    // A draft has no published tuples and no page#space link.
    const draft = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'draft', parentId: pageId })
    try {
      expect(await check(fgaClient, u, 'share', P(pageId))).toBe(true)
      // Private cuts space inheritance.
      const privatePair = [pageTuple('user:*', 'private', pageId), pageTuple('share_link:*', 'private', pageId)]
      await writeTuples(fgaClient, privatePair)
      expect(await check(fgaClient, u, 'share', P(pageId))).toBe(false)
      await deleteTuples(fgaClient, privatePair)
      // share_direct on the parent cascades to published children only.
      const v = 'user:crverbs-cascade'
      await writeTuples(fgaClient, [pageTuple(v, 'share_direct', pageId)])
      expect(await check(fgaClient, v, 'share', P(draft.id)), 'draft child stays creator-only').toBe(false)
      await writeTuples(fgaClient, [pageTuple('user:*', 'published', draft.id), pageTuple('share_link:*', 'published', draft.id)])
      expect(await check(fgaClient, v, 'share', P(draft.id)), 'published child inherits').toBe(true)
      await deleteTuples(fgaClient, [pageTuple(v, 'share_direct', pageId)])
    } finally {
      await deleteTuples(fgaClient, [spaceTuple]).catch(() => {})
      await deletePage(db, fgaClient, driver, { pageId: draft.id, userId: 'dev-user' }).catch(() => {})
    }
  })

  it('delete survives trash while publish is cut by restricted, frozen and trash', async () => {
    const del = 'user:crverbs-del2'
    const pub = 'user:crverbs-pub'
    await writeTuples(fgaClient, [pageTuple(del, 'delete_direct', pageId), pageTuple(pub, 'publish_direct', pageId)])
    try {
      expect(await check(fgaClient, pub, 'publish', P(pageId))).toBe(true)
      expect(await check(fgaClient, pub, 'edit', P(pageId)), 'publish grants no edit').toBe(false)
      // restricted is a per-principal deny
      await writeTuples(fgaClient, [pageTuple(pub, 'restricted', pageId)])
      expect(await check(fgaClient, pub, 'publish', P(pageId))).toBe(false)
      await deleteTuples(fgaClient, [pageTuple(pub, 'restricted', pageId)])
      const frozenPair = [pageTuple('user:*', 'frozen', pageId), pageTuple('share_link:*', 'frozen', pageId)]
      await writeTuples(fgaClient, frozenPair)
      expect(await check(fgaClient, pub, 'publish', P(pageId))).toBe(false)
      expect(await check(fgaClient, del, 'delete', P(pageId))).toBe(true)
      await deleteTuples(fgaClient, frozenPair)
      // delete is the restore/purge authority, so trash keeps it.
      const trashPair = [pageTuple('user:*', 'trashed', pageId), pageTuple('share_link:*', 'trashed', pageId)]
      await writeTuples(fgaClient, trashPair)
      expect(await check(fgaClient, pub, 'publish', P(pageId))).toBe(false)
      expect(await check(fgaClient, del, 'delete', P(pageId))).toBe(true)
      expect(await check(fgaClient, 'user:dev-user', 'settings', P(pageId))).toBe(true)
      await deleteTuples(fgaClient, trashPair)
    } finally {
      await deleteTuples(fgaClient, [pageTuple(del, 'delete_direct', pageId), pageTuple(pub, 'publish_direct', pageId)]).catch(() => {})
    }
  })

  it('capability holders are in the search document\'s viewers', async () => {
    const leafUser = 'user:crverbs-denorm-leaf'
    const spaceUser = 'user:crverbs-denorm-space'
    await writeTuples(fgaClient, [
      pageTuple(leafUser, 'delete_direct', pageId),
      { user: spaceUser, relation: 'publisher', object: `space:${spaceId}` },
    ])
    try {
      const doc = await buildSearchDoc(pool, fgaClient, pageId, tenant.id)
      expect(doc, 'doc built').toBeTruthy()
      expect(doc!.viewerUsers, 'delete_direct holder indexed').toContain(leafUser)
      expect(doc!.viewerUsers, 'space publisher indexed').toContain(spaceUser)
    } finally {
      await deleteTuples(fgaClient, [
        pageTuple(leafUser, 'delete_direct', pageId),
        { user: spaceUser, relation: 'publisher', object: `space:${spaceId}` },
      ]).catch(() => {})
    }
  })

  it('share_link and user:* are rejected by both the model and the route', async () => {
    for (const leaf of ['delete_direct', 'share_direct', 'settings_direct', 'publish_direct']) {
      await expect(writeTuples(fgaClient, [pageTuple('share_link:crverbs-x', leaf, pageId)]), leaf).rejects.toThrow()
      await expect(writeTuples(fgaClient, [pageTuple('user:*', leaf, pageId)]), `${leaf} wildcard`).rejects.toThrow()
    }
    // validateGrant rejects with 400 before reaching FGA.
    await expect(
      grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user', grantee: 'share_link:crverbs-x', relation: 'delete' }),
    ).rejects.toMatchObject({ statusCode: 400 })
    await expect(
      grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user', grantee: 'user:*', relation: 'publish' }),
    ).rejects.toMatchObject({ statusCode: 400 })
  })
})
