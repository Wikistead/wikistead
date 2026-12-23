// Page freeze is a model-level edit lock that manage bypasses. `frozen` (user:* and share_link:*) cuts
// edit for everyone below manage, and `frozen_guests` cuts it for share-link guests only. An edit-only
// link guest holds no view_base, so a full freeze removes their view too.
//
// Covers the model matrix, the write path (setPageFrozen/unsetPageFrozen) and the HTTP routes.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { fgaClient, check, checkRelation, writeTuples, deleteTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, getPage, listPages, setPageFrozen, unsetPageFrozen } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'
import { buildApp } from '../app.js'

const SA = 'frzdsl-space'
const PG = 'frzdsl-page'     // matrix page
const PG2 = 'frzdsl-scratch' // for the typed-wildcard case
const EDITOR = 'user:frzdsl-editor'      // space editor
const MANAGER = 'user:frzdsl-manager'    // space manager
const EDITLINK = 'share_link:frzdsl-editlink' // edit-only page link
const VIEWLINK = 'share_link:frzdsl-viewlink' // view+comment page link
const RESTRLINK = 'share_link:frzdsl-restrlink' // edit link that is also restricted

const page = (id: string) => ({ type: 'page' as const, id })

const base = [
  { user: `space:${SA}`, relation: 'space', object: `page:${PG}` },
  { user: `space:${SA}`, relation: 'space', object: `page:${PG2}` },
  { user: EDITOR, relation: 'editor_member', object: `space:${SA}` },
  { user: MANAGER, relation: 'manager', object: `space:${SA}` },
  { user: EDITLINK, relation: 'edit_direct', object: `page:${PG}` },
  { user: EDITLINK, relation: 'edit_direct', object: `page:${PG2}` },
  { user: VIEWLINK, relation: 'view_direct', object: `page:${PG}` },
  // open comment audience so the guest comment path is exercised
  { user: 'user:*', relation: 'comment_open', object: `space:${SA}` },
  { user: 'share_link:*', relation: 'comment_open', object: `space:${SA}` },
  // an edit link that is also restricted on PG
  { user: RESTRLINK, relation: 'edit_direct', object: `page:${PG}` },
  { user: RESTRLINK, relation: 'restricted', object: `page:${PG}` },
]
const FROZEN_PAIR = (id: string) => [
  { user: 'user:*', relation: 'frozen', object: `page:${id}` },
  { user: 'share_link:*', relation: 'frozen', object: `page:${id}` },
]
const GUESTS_MARKER = (id: string) => [{ user: 'share_link:*', relation: 'frozen_guests', object: `page:${id}` }]
const allMarkers = (id: string) => [...FROZEN_PAIR(id), ...GUESTS_MARKER(id)]

beforeAll(async () => {
  await writeTuples(fgaClient, base)
})

afterAll(async () => {
  await deleteTuples(fgaClient, base).catch(() => {})
  await deleteTuples(fgaClient, [...allMarkers(PG), ...allMarkers(PG2)]).catch(() => {})
})

const can = (user: string, relation: string, id: string) =>
  fgaClient.check({ user, relation, object: `page:${id}` }).then((r) => r.allowed ?? false)

describe('the freeze model matrix', () => {
  it('unfrozen pages behave as usual', async () => {
    expect(await can(EDITOR, 'edit', PG)).toBe(true)
    expect(await can(EDITLINK, 'edit', PG)).toBe(true)
    expect(await can(EDITLINK, 'view', PG)).toBe(true) // edit implies view
    expect(await can(MANAGER, 'edit', PG)).toBe(true)
    expect(await can(VIEWLINK, 'view', PG)).toBe(true)
    expect(await can(VIEWLINK, 'comment', PG)).toBe(true)
    expect(await can(RESTRLINK, 'edit', PG)).toBe(false) // restricted denies edit regardless
  })

  it('full freeze cuts member and guest edit, including direct link tuples, but not manage', async () => {
    await writeTuples(fgaClient, FROZEN_PAIR(PG))
    try {
      expect(await can(EDITOR, 'edit', PG)).toBe(false)   // member becomes read-only
      expect(await can(EDITOR, 'view', PG)).toBe(true)    // view survives
      expect(await can(EDITLINK, 'edit', PG)).toBe(false) // direct link edit is cut
      expect(await can(MANAGER, 'edit', PG)).toBe(true)   // manage bypass
      expect(await can(MANAGER, 'view', PG)).toBe(true)
    } finally {
      await deleteTuples(fgaClient, FROZEN_PAIR(PG))
    }
  })

  it('a full freeze takes view and comment from an edit-only link but not a view+comment one', async () => {
    await writeTuples(fgaClient, FROZEN_PAIR(PG))
    try {
      // the edit-only link has no view_base tuple
      expect(await can(EDITLINK, 'view', PG)).toBe(false)
      expect(await can(EDITLINK, 'comment', PG)).toBe(false)
      // view_direct keeps view and comment
      expect(await can(VIEWLINK, 'view', PG)).toBe(true)
      expect(await can(VIEWLINK, 'comment', PG)).toBe(true)
      // members can still comment
      expect(await can(EDITOR, 'comment', PG)).toBe(true)
    } finally {
      await deleteTuples(fgaClient, FROZEN_PAIR(PG))
    }
  })

  it('under frozen_guests members still edit but share-link guests do not', async () => {
    await writeTuples(fgaClient, GUESTS_MARKER(PG))
    try {
      expect(await can(EDITOR, 'edit', PG)).toBe(true)
      expect(await can(EDITLINK, 'edit', PG)).toBe(false)
      expect(await can(MANAGER, 'edit', PG)).toBe(true)
      expect(await can(EDITLINK, 'view', PG)).toBe(false) // its view came from edit
    } finally {
      await deleteTuples(fgaClient, GUESTS_MARKER(PG))
    }
  })

  it('restricted principals stay denied, frozen or not', async () => {
    expect(await can(RESTRLINK, 'edit', PG)).toBe(false)
    await writeTuples(fgaClient, FROZEN_PAIR(PG))
    try {
      expect(await can(RESTRLINK, 'edit', PG)).toBe(false)
      expect(await can(RESTRLINK, 'view', PG)).toBe(false) // restricted also denies view
    } finally {
      await deleteTuples(fgaClient, FROZEN_PAIR(PG))
    }
    expect(await can(RESTRLINK, 'edit', PG)).toBe(false)
  })

  it('user:* alone does not stop a share-link guest but the pair does', async () => {
    // A half-written state with only user:*, which misses share_link principals.
    await writeTuples(fgaClient, [{ user: 'user:*', relation: 'frozen', object: `page:${PG2}` }])
    expect(await can(EDITLINK, 'edit', PG2)).toBe(true) // guest can still edit
    await writeTuples(fgaClient, [{ user: 'share_link:*', relation: 'frozen', object: `page:${PG2}` }])
    expect(await can(EDITLINK, 'edit', PG2)).toBe(false) // blocked with both
    await deleteTuples(fgaClient, FROZEN_PAIR(PG2))
    expect(await can(EDITLINK, 'edit', PG2)).toBe(true) // restored
  })
})

// ── Write path and HTTP ──────────────────────────────────────────────────────────
describe('the freeze write path and HTTP routes', () => {
  const driver = new LogicalSearchDriver()
  let app: FastifyInstance
  let tenant: Tenant
  let db: TenantDb
  let spaceId: string
  let pageId: string
  const GUEST_LINK = 'frzdsl-httplink'
  const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }
  let guestAuth = ''
  const devH = { host: 'dev.localhost', authorization: 'Bearer dev-token' }

  beforeAll(async () => {
    app = await buildApp()
    await app.ready()
    const registry = new TenantRegistry(pool)
    tenant = (await registry.findBySlug('dev'))!
    db = await acquireTenantDb(tenant)
    const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'frzdsl-http-space' })
    spaceId = space.id
    const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'Freeze me' })
    pageId = p.id
    await writeTuples(fgaClient, [{ user: `share_link:${GUEST_LINK}`, relation: 'edit_direct', object: `page:${pageId}` }])
    const tok = await mintGuestToken(guestCfg, { tenantId: tenant.id, shareLinkId: GUEST_LINK, resource: { type: 'page', id: pageId }, capability: 'edit' })
    guestAuth = `Bearer ${tok}`
  }, 60_000)

  afterAll(async () => {
    await deleteTuples(fgaClient, [{ user: `share_link:${GUEST_LINK}`, relation: 'edit_direct', object: `page:${pageId}` }]).catch(() => {})
    await deleteTuples(fgaClient, allMarkers(pageId)).catch(() => {})
    await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
    await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
    await db.release()
    await app.close()
    await pool.end()
  }, 60_000)

  it('setPageFrozen writes the pair, switching level clears it, unfreeze clears all', async () => {
    await setPageFrozen(db, fgaClient, { pageId, tenantId: tenant.id, userId: 'dev-user', level: 'full' })
    expect(await checkRelation(fgaClient, 'user:__frz__', 'frozen', page(pageId))).toBe(true)
    expect(await checkRelation(fgaClient, 'share_link:__frz__', 'frozen', page(pageId))).toBe(true) // both halves
    // at most one level at a time
    await setPageFrozen(db, fgaClient, { pageId, tenantId: tenant.id, userId: 'dev-user', level: 'guests' })
    expect(await checkRelation(fgaClient, 'user:__frz__', 'frozen', page(pageId))).toBe(false)
    expect(await checkRelation(fgaClient, 'share_link:__frz__', 'frozen_guests', page(pageId))).toBe(true)
    // idempotent
    await setPageFrozen(db, fgaClient, { pageId, tenantId: tenant.id, userId: 'dev-user', level: 'guests' })
    // getPage reports the level
    expect((await getPage(db, fgaClient, { pageId, userId: 'dev-user' })).frozen).toBe('guests')
    await unsetPageFrozen(db, fgaClient, { pageId, tenantId: tenant.id, userId: 'dev-user' })
    expect(await checkRelation(fgaClient, 'share_link:__frz__', 'frozen_guests', page(pageId))).toBe(false)
    expect((await getPage(db, fgaClient, { pageId, userId: 'dev-user' })).frozen).toBe(null)
  })

  it('listPages includes the freeze level for the tree badge', async () => {
    await setPageFrozen(db, fgaClient, { pageId, tenantId: tenant.id, userId: 'dev-user', level: 'full' })
    const frozenTree = await listPages(db, fgaClient, { spaceId, subject: 'user:dev-user' })
    expect(frozenTree.find((p) => p.id === pageId)?.frozen).toBe('full')
    await unsetPageFrozen(db, fgaClient, { pageId, tenantId: tenant.id, userId: 'dev-user' })
    const thawedTree = await listPages(db, fgaClient, { spaceId, subject: 'user:dev-user' })
    expect(thawedTree.find((p) => p.id === pageId)?.frozen).toBe(null)
  })

  it('freeze and unfreeze require manage (403 otherwise)', async () => {
    await expect(setPageFrozen(db, fgaClient, { pageId, tenantId: tenant.id, userId: 'frzdsl-nobody', level: 'full' }))
      .rejects.toMatchObject({ statusCode: 403 })
    await expect(unsetPageFrozen(db, fgaClient, { pageId, tenantId: tenant.id, userId: 'frzdsl-nobody' }))
      .rejects.toMatchObject({ statusCode: 403 })
  })

  it('the route validates the level and a frozen edit-link guest cannot publish until unfreeze', async () => {
    const bad = await app.inject({ method: 'POST', url: `/pages/${pageId}/freeze`, headers: devH, payload: { level: 'nope' } })
    expect(bad.statusCode).toBe(400)

    const frz = await app.inject({ method: 'POST', url: `/pages/${pageId}/freeze`, headers: devH, payload: { level: 'full' } })
    expect(frz.statusCode).toBe(204)
    // the page payload carries the level, and the manager still has edit
    const meta = await app.inject({ method: 'GET', url: `/pages/${pageId}`, headers: devH })
    expect(meta.json().frozen).toBe('full')
    expect(meta.json().capability).toBe('edit')

    // every edit path goes through check(edit)
    const deniedPublish = await app.inject({ method: 'POST', url: `/pages/${pageId}/publish`, headers: { host: 'dev.localhost', authorization: guestAuth } })
    expect(deniedPublish.statusCode).toBe(403)

    const unfrz = await app.inject({ method: 'DELETE', url: `/pages/${pageId}/freeze`, headers: devH })
    expect(unfrz.statusCode).toBe(204)
    const restoredPublish = await app.inject({ method: 'POST', url: `/pages/${pageId}/publish`, headers: { host: 'dev.localhost', authorization: guestAuth } })
    expect(restoredPublish.statusCode).not.toBe(403) // no longer refused
  })
})
