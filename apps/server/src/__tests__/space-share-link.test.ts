import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, checkRelation, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { provisionTenant } from '../auth/provisioning.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, publishPage, deletePage, listPages } from '../routes/pages.js'
import { createShareLink, revokeShareLink } from '../routes/share-links.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const OWNER = 'spacelink-owner'

let tenantId: string
let db: TenantDb
let spaceA: string
let spaceB: string
let pageA1: string
let pageA2: string
let pageB1: string

const canView = (linkId: string, pageId: string) =>
  checkRelation(fgaClient, `share_link:${linkId}`, 'view', { type: 'page', id: pageId })

beforeAll(async () => {
  ;({ tenantId } = await provisionTenant(fgaClient, { slug: `spacelink-${Date.now().toString(36)}`, admin: { sub: OWNER } }))
  db = await acquireTenantDb(asTenant(tenantId))
  spaceA = (await createSpace(db, fgaClient, { tenantId, userId: OWNER, plan: 'free', name: 'A' })).id
  spaceB = (await createSpace(db, fgaClient, { tenantId, userId: OWNER, plan: 'free', name: 'B' })).id
  pageA1 = (await createPage(db, fgaClient, driver, { tenantId, spaceId: spaceA, userId: OWNER, title: 'A1' })).id
  pageA2 = (await createPage(db, fgaClient, driver, { tenantId, spaceId: spaceA, userId: OWNER, title: 'A2' })).id
  pageB1 = (await createPage(db, fgaClient, driver, { tenantId, spaceId: spaceB, userId: OWNER, title: 'B1' })).id
  // A space link exposes published pages (publishing writes page#space, which enables inheritance).
  // Drafts stay creator-only.
  for (const id of [pageA1, pageA2, pageB1]) {
    await publishPage(db, fgaClient, driver, storage, { pageId: id, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
  }
})

afterAll(async () => {
  await deleteSpace(db, fgaClient, driver, { tenantId, spaceId: spaceA, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId, spaceId: spaceB, userId: OWNER }).catch(() => {})
  await admin`DELETE FROM share_links WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
  await db.release()
  await admin.end()
  await pool.end()
})

describe('space share-link issuance', () => {
  it('lets a space manager create a view link covering the whole space', async () => {
    const link = await createShareLink(db, fgaClient, { tenantId, plan: 'free', userId: OWNER, resource: { type: 'space', id: spaceA }, capability: 'view', expiresInSeconds: null })
    expect(link.resource).toEqual({ type: 'space', id: spaceA })
    expect(await canView(link.id, pageA1)).toBe(true) // every page in A
    expect(await canView(link.id, pageA2)).toBe(true)
    await revokeShareLink(db, fgaClient, { id: link.id, userId: OWNER, tenantId })
  })

  it('does not grant pages in another space', async () => {
    const link = await createShareLink(db, fgaClient, { tenantId, plan: 'free', userId: OWNER, resource: { type: 'space', id: spaceA }, capability: 'view', expiresInSeconds: null })
    expect(await canView(link.id, pageB1)).toBe(false) // B1 is in space B
    await revokeShareLink(db, fgaClient, { id: link.id, userId: OWNER, tenantId })
  })

  it('does not interfere with a page-scoped share link (independent tuples)', async () => {
    const spaceLink = await createShareLink(db, fgaClient, { tenantId, plan: 'free', userId: OWNER, resource: { type: 'space', id: spaceA }, capability: 'view', expiresInSeconds: null })
    const pageLink = await createShareLink(db, fgaClient, { tenantId, plan: 'free', userId: OWNER, resource: { type: 'page', id: pageB1 }, capability: 'view', expiresInSeconds: null })
    // each link sees only its own resource
    expect(await canView(spaceLink.id, pageA1)).toBe(true)
    expect(await canView(spaceLink.id, pageB1)).toBe(false)
    expect(await canView(pageLink.id, pageB1)).toBe(true)
    expect(await canView(pageLink.id, pageA1)).toBe(false)
    // revoking the page link leaves the space link intact
    await revokeShareLink(db, fgaClient, { id: pageLink.id, userId: OWNER, tenantId })
    expect(await canView(spaceLink.id, pageA1)).toBe(true)
    await revokeShareLink(db, fgaClient, { id: spaceLink.id, userId: OWNER, tenantId })
  })

  it('revokes view for all pages at once and leaves other links intact', async () => {
    const link1 = await createShareLink(db, fgaClient, { tenantId, plan: 'free', userId: OWNER, resource: { type: 'space', id: spaceA }, capability: 'view', expiresInSeconds: null })
    const link2 = await createShareLink(db, fgaClient, { tenantId, plan: 'free', userId: OWNER, resource: { type: 'space', id: spaceA }, capability: 'view', expiresInSeconds: null })
    await revokeShareLink(db, fgaClient, { id: link1.id, userId: OWNER, tenantId }) // one tuple delete
    expect(await canView(link1.id, pageA1)).toBe(false)
    expect(await canView(link1.id, pageA2)).toBe(false) // all of A's pages cut at once
    expect(await canView(link2.id, pageA1)).toBe(true) // the other space link is independent
    await revokeShareLink(db, fgaClient, { id: link2.id, userId: OWNER, tenantId })
  })

  it('lists the space\'s published pages for a space-link guest', async () => {
    const link = await createShareLink(db, fgaClient, { tenantId, plan: 'free', userId: OWNER, resource: { type: 'space', id: spaceA }, capability: 'view', expiresInSeconds: null })
    const draft = await createPage(db, fgaClient, driver, { tenantId, spaceId: spaceA, userId: OWNER, title: 'DraftA' }) // not published
    try {
      const subject = `share_link:${link.id}`
      const ctx = { current_time: new Date().toISOString() }
      const aPages = (await listPages(db, fgaClient, { spaceId: spaceA, subject, context: ctx })).map((p) => p.id)
      expect(aPages).toContain(pageA1)
      expect(aPages).toContain(pageA2) // published pages in A
      expect(aPages).not.toContain(draft.id) // drafts are creator-only
      // cross-space: A's link lists nothing in space B
      const bPages = await listPages(db, fgaClient, { spaceId: spaceB, subject, context: ctx })
      expect(bPages).toHaveLength(0)
    } finally {
      await deletePage(db, fgaClient, driver, { pageId: draft.id, userId: OWNER }).catch(() => {})
      await revokeShareLink(db, fgaClient, { id: link.id, userId: OWNER, tenantId })
    }
  })

  it('issues an edit space link (one space#editor tuple)', async () => {
    // Self-host resolves entitlements to UNLIMITED, so no 402 here.
    const link = await createShareLink(db, fgaClient, { tenantId, plan: 'free', userId: OWNER, resource: { type: 'space', id: spaceA }, capability: 'edit', expiresInSeconds: null })
    expect(link.capability).toBe('edit')
    expect((await fgaClient.check({ user: `share_link:${link.id}`, relation: 'editor', object: `space:${spaceA}` })).allowed).toBe(true)
    await revokeShareLink(db, fgaClient, { tenantId, userId: OWNER, id: link.id })
    expect((await fgaClient.check({ user: `share_link:${link.id}`, relation: 'editor', object: `space:${spaceA}` })).allowed).toBe(false)
  })

  it('requires space manage (a non-manager is 403)', async () => {
    await expect(
      createShareLink(db, fgaClient, { tenantId, plan: 'free', userId: 'spacelink-stranger', resource: { type: 'space', id: spaceA }, capability: 'view', expiresInSeconds: null }),
    ).rejects.toMatchObject({ statusCode: 403 })
  })
})
