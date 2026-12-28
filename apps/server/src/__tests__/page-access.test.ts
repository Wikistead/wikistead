import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, deleteObjectTuples, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver, buildSearchDoc } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, grantPageAccess, revokePageAccess, listAllPageAccess, restrictPageAccess, unrestrictPageAccess, listAllPageRestrictions, setPagePrivate, unsetPagePrivate, isPagePrivate, listPages, getPage, getPublished } from '../routes/pages.js'
import { createShareLink, listAllShareLinks, revokeShareLink, revokeResourceShareLinks } from '../routes/share-links.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const GRANTEE = 'user:pa-grantee'
const STRANGER = 'pa-stranger'
const TITLE = `paccess${Date.now().toString(36)}`
const ydoc = (t: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, t); return d })()))
const wait = () => new Promise((r) => setTimeout(r, 500))
const search = (userId: string) => driver.search({ tenantId: TENANT, userId, groups: [], q: TITLE })

let db: TenantDb, spaceId: string, pageId: string

beforeAll(async () => {
  await driver.ensureIndex()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: 'pa-space' })).id
  // A draft page: granting on it invites someone to it.
  pageId = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: TITLE })).id
  await admin`UPDATE pages SET ydoc = ${ydoc(`# ${TITLE}\n`)} WHERE id = ${pageId}`
}, 30_000)

afterAll(async () => {
  await driver.deleteDoc(pageId).catch(() => {})
  await deleteObjectTuples(fgaClient, `page:${pageId}`).catch(() => {})
  await admin`DELETE FROM search_outbox WHERE page_id = ${pageId}`.catch(() => {})
  // Delete only this file's rows: other test files share tenant_dev's audit chain.
  const targets = [`page:${pageId}`, `space:${spaceId}`]
  await admin`DELETE FROM audit_log WHERE tenant_id = ${TENANT} AND target = ANY(${targets})`.catch(() => {})
  await admin`DELETE FROM audit_outbox WHERE tenant_id = ${TENANT} AND target = ANY(${targets})`.catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${pageId}`.catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await admin.end()
  await pool.end()
}, 30_000)

describe('per-page access (grant/revoke/list)', () => {
  it('a manager grants view (invite to a draft): grantee gains FGA view and appears in search', async () => {
    expect(await check(fgaClient, GRANTEE, 'view', { type: 'page', id: pageId })).toBe(false)
    await grantPageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user', grantee: GRANTEE, relation: 'view' })
    expect(await check(fgaClient, GRANTEE, 'view', { type: 'page', id: pageId })).toBe(true)
    const doc = await buildSearchDoc(pool, fgaClient, pageId, TENANT)
    expect(doc!.viewerUsers).toContain(GRANTEE)
    await driver.upsertDoc(doc!)
    await wait()
    expect((await search('pa-grantee')).some((h) => h.id === pageId)).toBe(true)
  })

  it('a non-manager cannot grant (403)', async () => {
    await expect(grantPageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: STRANGER, grantee: 'user:pa-x', relation: 'view' }))
      .rejects.toMatchObject({ statusCode: 403 })
  })

  it('lists direct grantees for a manager and rejects a non-manager with 403', async () => {
    const list = await listAllPageAccess(fgaClient, db, { pageId, tenantId: TENANT, userId: 'dev-user' })
    // Rows also carry a display name, so match only on the fields that matter.
    expect(list).toEqual(expect.arrayContaining([
      expect.objectContaining({ grantee: GRANTEE, relation: 'view' }),
      expect.objectContaining({ grantee: 'user:dev-user', relation: 'manage' }), // the creator's grant
    ]))
    // The key is present even when the member has no name.
    expect(list.find((g) => g.grantee === 'user:dev-user')).toHaveProperty('displayName')
    await expect(listAllPageAccess(fgaClient, db, { pageId, tenantId: TENANT, userId: STRANGER })).rejects.toMatchObject({ statusCode: 403 })
  })

  it('revoke removes FGA view and drops the grantee from search', async () => {
    await revokePageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user', grantee: GRANTEE, relation: 'view' })
    expect(await check(fgaClient, GRANTEE, 'view', { type: 'page', id: pageId })).toBe(false)
    const doc = await buildSearchDoc(pool, fgaClient, pageId, TENANT)
    expect(doc!.viewerUsers).not.toContain(GRANTEE)
    await driver.upsertDoc(doc!)
    await wait()
    expect((await search('pa-grantee')).some((h) => h.id === pageId)).toBe(false)
  })

  it('rejects an invalid grantee or relation (400)', async () => {
    await expect(grantPageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user', grantee: 'share_link:x', relation: 'view' }))
      .rejects.toMatchObject({ statusCode: 400 })
    await expect(grantPageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user', grantee: 'user:*', relation: 'view' }))
      .rejects.toMatchObject({ statusCode: 400 })
    await expect(grantPageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user', grantee: GRANTEE, relation: 'owner' }))
      .rejects.toMatchObject({ statusCode: 400 })
  })

})

// Restrictions (deny) use the same manage-gated routes.
describe('per-page restrict (monotonic deny)', () => {
  const R = 'user:pa-restrictee'
  // Earlier cases delete the page's tuples, so restore the creator's `manage`.
  beforeAll(async () => { await writeTuples(fgaClient, [{ user: 'user:dev-user', relation: 'manage_direct', object: `page:${pageId}` }]).catch(() => {}) })
  afterAll(async () => { await deleteObjectTuples(fgaClient, `page:${pageId}`).catch(() => {}) })

  it('restrict removes view, lists the deny and unrestrict restores it', async () => {
    await grantPageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user', grantee: R, relation: 'view' })
    expect(await check(fgaClient, R, 'view', { type: 'page', id: pageId })).toBe(true)
    await restrictPageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user', principal: R })
    expect(await check(fgaClient, R, 'view', { type: 'page', id: pageId })).toBe(false)
    // the deny lives in the restriction list
    expect(await listAllPageRestrictions(db, fgaClient, { pageId, userId: 'dev-user' })).toEqual(
      expect.arrayContaining([expect.objectContaining({ principal: R })]),
    )
    await unrestrictPageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user', principal: R })
    expect(await check(fgaClient, R, 'view', { type: 'page', id: pageId })).toBe(true)
  })

  it('a non-manager cannot restrict / list restrictions (403)', async () => {
    await expect(restrictPageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: STRANGER, principal: R }))
      .rejects.toMatchObject({ statusCode: 403 })
    await expect(listAllPageRestrictions(db, fgaClient, { pageId, userId: STRANGER })).rejects.toMatchObject({ statusCode: 403 })
  })

  it('rejects a wildcard restrictee but accepts a specific share_link', async () => {
    await expect(restrictPageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user', principal: 'user:*' }))
      .rejects.toMatchObject({ statusCode: 400 })
    await expect(restrictPageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user', principal: 'share_link:*' }))
      .rejects.toMatchObject({ statusCode: 400 })
    // A folder-link guest can be excluded from one child page.
    await restrictPageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user', principal: 'share_link:specific-link' })
  })
})

// Private (allowlist) pages. Setting private also strips the public grant.
describe('per-page private (allowlist)', () => {
  const publicTuple = () => ({ user: 'user:*', relation: 'view_base', object: `page:${pageId}` })
  const ALLOWED = 'user:pa-allowed'
  // The restrict tests deleted the creator's `manage`, so restore it.
  beforeAll(async () => { await writeTuples(fgaClient, [{ user: 'user:dev-user', relation: 'manage_direct', object: `page:${pageId}` }]).catch(() => {}) })
  afterAll(async () => { await deleteObjectTuples(fgaClient, `page:${pageId}`).catch(() => {}) })
  afterEach(async () => {
    await unsetPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user' }).catch(() => {})
    await deleteObjectTuples(fgaClient, `page:${pageId}`).catch(() => {}) // clear public and direct grants
    // restore the creator's manage grant for later tests
    await writeTuples(fgaClient, [{ user: 'user:dev-user', relation: 'manage_direct', object: `page:${pageId}` }]).catch(() => {})
  })

  it('setPagePrivate marks private, strips public and keeps a direct grant', async () => {
    await writeTuples(fgaClient, [publicTuple()])
    await grantPageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user', grantee: ALLOWED, relation: 'view' })
    const before = await buildSearchDoc(pool, fgaClient, pageId, TENANT)
    expect(before!.isPublic).toBe(true)

    await setPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user' })
    expect(await isPagePrivate(db, fgaClient, { pageId, userId: 'dev-user' })).toMatchObject({ private: true })

    // is_public is now false and the public grant is gone.
    const after = await buildSearchDoc(pool, fgaClient, pageId, TENANT)
    expect(after!.isPublic).toBe(false)
    expect(await check(fgaClient, 'user:pa-anon', 'view', { type: 'page', id: pageId })).toBe(false)
 // the allow-listed grantee can still view
    expect(await check(fgaClient, ALLOWED, 'view', { type: 'page', id: pageId })).toBe(true)
  })

  it('a private page drops space-inherited members from the search doc ', async () => {
    const SPACE_MEMBER = 'user:pa-spacemember'
    // simulate a published page and a space viewer with no page grant
    await writeTuples(fgaClient, [
      { user: `space:${spaceId}`, relation: 'space', object: `page:${pageId}` },
      { user: SPACE_MEMBER, relation: 'viewer', object: `space:${spaceId}` },
    ])
    const shared = await buildSearchDoc(pool, fgaClient, pageId, TENANT)
    expect(shared!.viewerUsers).toContain(SPACE_MEMBER) // inherited through the space

    await setPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user' })
    const priv = await buildSearchDoc(pool, fgaClient, pageId, TENANT)
    expect(priv!.viewerUsers).not.toContain(SPACE_MEMBER) // space inheritance is cut

    await deleteTuples(fgaClient, [{ user: SPACE_MEMBER, relation: 'viewer', object: `space:${spaceId}` }]).catch(() => {})
  })

  it('making a page private revokes its page share links', async () => {
    // a page share link is a direct grant that does not go through the space
    const link = await createShareLink(db, fgaClient, { tenantId: TENANT, plan: 'free', userId: 'dev-user', resource: { type: 'page', id: pageId }, capability: 'view', expiresInSeconds: null })
    expect(await check(fgaClient, `share_link:${link.id}`, 'view', { type: 'page', id: pageId })).toBe(true) // active before

    await setPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user' })

    // the tuple is deleted and the row is marked revoked
    expect(await check(fgaClient, `share_link:${link.id}`, 'view', { type: 'page', id: pageId })).toBe(false)
    const active = await listAllShareLinks(db, fgaClient, { userId: 'dev-user', resource: { type: 'page', id: pageId } })
    expect(active.find((l) => l.id === link.id)).toBeUndefined()

    // turning private off does not restore the revoked link
    await unsetPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user' })
    expect(await check(fgaClient, `share_link:${link.id}`, 'view', { type: 'page', id: pageId })).toBe(false)
  })

  it('privatising a page keeps the space share link', async () => {
    // The model already cuts a space link from private pages, and revoking it would break other pages.
    const spaceLink = await createShareLink(db, fgaClient, { tenantId: TENANT, plan: 'free', userId: 'dev-user', resource: { type: 'space', id: spaceId }, capability: 'view', expiresInSeconds: null })

    await setPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user' })

    // The space link stays active.
    const spaceLinks = await listAllShareLinks(db, fgaClient, { userId: 'dev-user', resource: { type: 'space', id: spaceId } })
    expect(spaceLinks.find((l) => l.id === spaceLink.id)).toBeDefined()
    await revokeShareLink(db, fgaClient, { id: spaceLink.id, userId: 'dev-user', tenantId: TENANT }).catch(() => {})
  })

  it('privatising a page does not revoke another page\'s share links (scoped to the page)', async () => {
    const other = await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'other' })
    const otherLink = await createShareLink(db, fgaClient, { tenantId: TENANT, plan: 'free', userId: 'dev-user', resource: { type: 'page', id: other.id }, capability: 'view', expiresInSeconds: null })
    await setPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user' })
    // the other page's link is untouched
    expect(await check(fgaClient, `share_link:${otherLink.id}`, 'view', { type: 'page', id: other.id })).toBe(true)
    await deleteObjectTuples(fgaClient, `page:${other.id}`).catch(() => {})
  })

  it('unsetPagePrivate clears the marker', async () => {
    await setPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user' })
    expect(await isPagePrivate(db, fgaClient, { pageId, userId: 'dev-user' })).toMatchObject({ private: true })
    await unsetPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user' })
    expect(await isPagePrivate(db, fgaClient, { pageId, userId: 'dev-user' })).toMatchObject({ private: false })
  })

  it('a partial FGA delete failure keeps the page private and the link recoverable', async () => {
    // Two page links. The FGA delete of linkB fails.
    const linkA = await createShareLink(db, fgaClient, { tenantId: TENANT, plan: 'free', userId: 'dev-user', resource: { type: 'page', id: pageId }, capability: 'view', expiresInSeconds: null })
    const linkB = await createShareLink(db, fgaClient, { tenantId: TENANT, plan: 'free', userId: 'dev-user', resource: { type: 'page', id: pageId }, capability: 'edit', expiresInSeconds: null })
    const realWrite = fgaClient.write.bind(fgaClient)
    const spy = vi.spyOn(fgaClient, 'write').mockImplementation(async (body: Parameters<typeof realWrite>[0]) => {
      if ((body?.deletes ?? []).some((d) => d.user === `share_link:${linkB.id}`)) throw new Error('fga transient down')
      return realWrite(body)
    })
    try {
      await setPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user' })
    } finally { spy.mockRestore() }

    // The page is private despite the failed revoke.
    expect(await isPagePrivate(db, fgaClient, { pageId, userId: 'dev-user' })).toMatchObject({ private: true })

    expect(await check(fgaClient, `share_link:${linkA.id}`, 'view', { type: 'page', id: pageId })).toBe(false)
    // linkB is still live and left unrevoked, so it can be retried.
    expect(await check(fgaClient, `share_link:${linkB.id}`, 'edit', { type: 'page', id: pageId })).toBe(true)
    const active = await listAllShareLinks(db, fgaClient, { userId: 'dev-user', resource: { type: 'page', id: pageId } })
    expect(active.find((l) => l.id === linkB.id)).toBeDefined() // still active
    expect(active.find((l) => l.id === linkA.id)).toBeUndefined()

    // Running again picks up linkB.
    const res = await revokeResourceShareLinks(db, fgaClient, { type: 'page', id: pageId }, TENANT, 'dev-user')
    expect(res.failed).toHaveLength(0)
    expect(res.revoked.map((r) => r.id)).toContain(linkB.id)
    expect(await check(fgaClient, `share_link:${linkB.id}`, 'edit', { type: 'page', id: pageId })).toBe(false)
    await unsetPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user' })
  })

  it('listPages / getPage expose the private flag to a viewer on the allowlist ', async () => {
    // An allowlisted viewer still sees the page, marked private in the tree and on the page.
    await grantPageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user', grantee: `user:${STRANGER}`, relation: 'view' })
    await setPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user' })
    const tree = await listPages(db, fgaClient, { spaceId, subject: `user:${STRANGER}` })
    expect(tree.find((p) => p.id === pageId)?.private).toBe(true)
    expect((await getPage(db, fgaClient, { pageId, userId: STRANGER })).private).toBe(true)
    // A page with only a deny is not private.
    await unsetPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user' })
    expect((await getPage(db, fgaClient, { pageId, userId: STRANGER })).private).toBe(false)
    await revokePageAccess(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: 'dev-user', grantee: `user:${STRANGER}`, relation: 'view' })
  })

  it('a non-manager cannot toggle or read private (403)', async () => {
    await expect(setPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: STRANGER }))
      .rejects.toMatchObject({ statusCode: 403 })
    await expect(unsetPagePrivate(db, fgaClient, driver, { pageId, tenantId: TENANT, userId: STRANGER }))
      .rejects.toMatchObject({ statusCode: 403 })
    await expect(isPagePrivate(db, fgaClient, { pageId, userId: STRANGER })).rejects.toMatchObject({ statusCode: 403 })
  })

})

// A page a member cannot view, a missing id and another tenant's id all return 404 on reads, so
// existence is not revealed. Edit and manage actions still return 403.
describe('read paths return 404 for pages the caller cannot view', () => {
  it('getPage returns 404 for denied, missing and cross-tenant ids', async () => {
    const hidden = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: `hidden-${Date.now().toString(36)}` })).id // a draft STRANGER cannot view
    await expect(getPage(db, fgaClient, { pageId: hidden, userId: STRANGER })).rejects.toMatchObject({ statusCode: 404 }) // view denied
    await expect(getPage(db, fgaClient, { pageId: 'no_such_page_xyz', userId: STRANGER })).rejects.toMatchObject({ statusCode: 404 }) // non-existent
    await expect(getPage(db, fgaClient, { pageId: '00000000-0000-0000-0000-000000000000', userId: STRANGER })).rejects.toMatchObject({ statusCode: 404 }) // unknown or cross-tenant
    await deleteObjectTuples(fgaClient, `page:${hidden}`).catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${hidden}`.catch(() => {})
  })

  it('getPublished returns 404 for the same three cases', async () => {
    const hidden = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: `hidpub-${Date.now().toString(36)}` })).id
    await expect(getPublished(db, fgaClient, { pageId: hidden, subject: `user:${STRANGER}` })).rejects.toMatchObject({ statusCode: 404 })
    await expect(getPublished(db, fgaClient, { pageId: 'no_such_page_xyz', subject: `user:${STRANGER}` })).rejects.toMatchObject({ statusCode: 404 })
    await expect(getPublished(db, fgaClient, { pageId: '00000000-0000-0000-0000-000000000000', subject: `user:${STRANGER}` })).rejects.toMatchObject({ statusCode: 404 })
    await deleteObjectTuples(fgaClient, `page:${hidden}`).catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${hidden}`.catch(() => {})
  })
})
