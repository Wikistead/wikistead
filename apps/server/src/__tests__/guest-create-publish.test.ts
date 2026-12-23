import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { createSpace } from '../routes/spaces.js'
import { createPage, publishPage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string, slug: string): Tenant => ({ id, slug, plan: 'free', isolation: 'logical' }) as Tenant
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 3600 }

let app: FastifyInstance
let db: TenantDb
let pt: PrivateTenant
let TENANT: string
let HOST: string
let dev: { host: string; authorization: string; 'content-type': string }
let spaceId: string
let seedPageId: string // a published member page for page-link cases
const createdPages: string[] = []

const resetCaps = () => admin`
  UPDATE tenant_settings SET abuse_create_page_link_max = NULL, abuse_create_page_session_max = NULL,
    abuse_attach_count_link_max = NULL, abuse_attach_count_session_max = NULL, abuse_attach_guest_max_bytes = NULL
  WHERE tenant_id = ${TENANT}`

async function mkSpaceLink(capability: 'view' | 'edit'): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/share-links', headers: dev, payload: { resource: { type: 'space', id: spaceId }, capability, expiresInSeconds: null } })
  expect(r.statusCode, r.body).toBe(201)
  return (r.json() as { id: string }).id
}
const mkSpaceTok = (linkId: string, capability: 'view' | 'edit', anonId: string) =>
  mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: linkId, resource: { type: 'space', id: spaceId }, capability, anonId })
let seq = 0
const anon = () => `anon:${(Date.now() + seq++).toString(16).slice(-12).padStart(12, '0')}`
const guestHeaders = (token: string) => ({ host: HOST, authorization: `Bearer ${token}`, 'content-type': 'application/json' })
const createAsGuest = (token: string, body: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url: `/spaces/${spaceId}/pages`, headers: guestHeaders(token), payload: { title: 'guest page', ...body } })

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  // A private tenant: guest-token-refresh.test.ts writes the same tenant_settings cap columns and
  // may run concurrently.
  pt = await privateTenant(admin, 'gcpguest')
  TENANT = pt.id
  HOST = pt.H.host
  dev = pt.H
  // privateTenant seeds no tenant_settings row, and the cap UPDATEs need one.
  await admin`INSERT INTO tenant_settings (tenant_id) VALUES (${TENANT}) ON CONFLICT (tenant_id) DO NOTHING`
  await resetCaps()
  db = await acquireTenantDb(asTenant(TENANT, pt.slug))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `gcpguest-${Date.now().toString(36)}` })).id
  seedPageId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'seed' })).id
  await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: seedPageId, subject: 'user:dev-user', createdBy: 'user:dev-user' })
}, 30_000)

afterEach(async () => { await resetCaps() })

afterAll(async () => {
  await resetCaps()
  for (const id of [...createdPages, seedPageId]) {
    await app.searchDriver.deleteDoc(id).catch(() => {})
    await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
    await admin`DELETE FROM attachments WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM revisions WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM search_outbox WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM notifications WHERE event_id IN (SELECT id FROM feed_events WHERE page_id = ${id})`.catch(() => {})
    await admin`DELETE FROM feed_events WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${id}`.catch(() => {})
  }
  await admin`DELETE FROM share_links WHERE resource_id = ${spaceId} OR resource_id = ${seedPageId}`.catch(() => {})
  await deleteObjectTuples(fgaClient, `space:${spaceId}`).catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
  await db.release()
  await pt.dispose().catch(() => {})
  await app.close()
  await admin.end()
  await pool.end()
}, 30_000)

describe('guest create-publish', () => {
  it('a space edit-link guest creates a published page under the anon id and can edit it', async () => {
    const anonId = anon()
    const tok = await mkSpaceTok(await mkSpaceLink('edit'), 'edit', anonId)
    const r = await createAsGuest(tok, { title: 'wiki page' })
    expect(r.statusCode, r.body).toBe(201)
    const page = r.json() as { id: string; title: string; published: boolean }
    createdPages.push(page.id)
    expect(page.title).toBe('wiki page')
    expect(page.published).toBe(true) // also in the response

    // row state and release tuples are present
    const [row] = await admin`SELECT published_at, published_md, published_revision_id, created_by FROM pages WHERE id = ${page.id}`
    expect(row.published_at).not.toBeNull()
    expect(row.published_md).toBe('')
    expect(row.published_revision_id).not.toBeNull()
    expect(row.created_by).toBe(anonId) // anon id, never a member sub
    const [rev] = await admin`SELECT created_by, size_bytes FROM revisions WHERE id = ${row.published_revision_id}`
    expect(rev.created_by).toBe(anonId)
    expect(rev.size_bytes).not.toBeNull() // set at write time
    const { tuples } = await fgaClient.read({ object: `page:${page.id}` })
    const has = (relation: string, user: string) => (tuples ?? []).some((t) => t.key?.relation === relation && t.key?.user === user)
    expect(has('space', `space:${spaceId}`)).toBe(true)
    expect(has('published', 'user:*')).toBe(true)
    expect(has('published', 'share_link:*')).toBe(true)
    expect(has('manage_direct', anonId)).toBe(false) // guests get no manage

    // the creating link can edit via edit_from_space
    const pub = await app.inject({ method: 'POST', url: `/pages/${page.id}/publish`, headers: { host: HOST, authorization: `Bearer ${tok}` } })
    expect(pub.statusCode, pub.body).toBe(200)
    // and sees it in the tree
    const list = await app.inject({ method: 'GET', url: `/spaces/${spaceId}/pages`, headers: guestHeaders(tok) })
    expect((list.json() as { pages: { id: string }[] }).pages.map((p) => p.id)).toContain(page.id)
  })

  it('view space links (401) and page edit links (403) cannot create', async () => {
    const viewTok = await mkSpaceTok(await mkSpaceLink('view'), 'view', anon())
    // The auth hook rejects a view token on an edit route.
    // For admitted tokens FGA (space#editor) decides.
    expect((await createAsGuest(viewTok)).statusCode).toBe(401)

    const pl = await app.inject({ method: 'POST', url: '/share-links', headers: dev, payload: { resource: { type: 'page', id: seedPageId }, capability: 'edit', expiresInSeconds: null } })
    expect(pl.statusCode).toBe(201)
    const pageTok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: (pl.json() as { id: string }).id, resource: { type: 'page', id: seedPageId }, capability: 'edit', anonId: anon() })
    expect((await createAsGuest(pageTok)).statusCode).toBe(403) // page edit is not space editor
  })

  it("guests' templateId/fromPageId are ignored", async () => {
    const tok = await mkSpaceTok(await mkSpaceLink('edit'), 'edit', anon())
    const r = await createAsGuest(tok, { title: 'no-seed', fromPageId: seedPageId, templateId: '00000000-0000-0000-0000-000000000000' })
    expect(r.statusCode, r.body).toBe(201) // not 404: the field is never resolved
    const page = r.json() as { id: string }
    createdPages.push(page.id)
    const [row] = await admin`SELECT published_md, ydoc FROM pages WHERE id = ${page.id}`
    expect(row.published_md).toBe('') // nothing copied
    expect(row.ydoc).toBeNull()
  })

  it('a guest can nest under a viewable published page', async () => {
    const tok = await mkSpaceTok(await mkSpaceLink('edit'), 'edit', anon())
    const r = await createAsGuest(tok, { title: 'child', parentId: seedPageId })
    expect(r.statusCode, r.body).toBe(201)
    const page = r.json() as { id: string; parentId: string | null }
    createdPages.push(page.id)
    expect(page.parentId).toBe(seedPageId)
  })

  it('a guest cannot nest under an unviewable draft (404)', async () => {
    const draftId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'member draft' })).id
    createdPages.push(draftId)
    const tok = await mkSpaceTok(await mkSpaceLink('edit'), 'edit', anon())
    const r = await createAsGuest(tok, { parentId: draftId })
    expect(r.statusCode).toBe(404) // not 400, which would reveal the draft
  })

  it('the page cap returns 429 with a static reason, shared by sessions on one link', async () => {
    await admin`UPDATE tenant_settings SET abuse_create_page_link_max = 1 WHERE tenant_id = ${TENANT}`
    const link = await mkSpaceLink('edit')
    const s1 = await mkSpaceTok(link, 'edit', anon())
    const s2 = await mkSpaceTok(link, 'edit', anon())
    const first = await createAsGuest(s1)
    expect(first.statusCode, first.body).toBe(201)
    createdPages.push((first.json() as { id: string }).id)
    const second = await createAsGuest(s2)
    expect(second.statusCode).toBe(429)
    expect(second.json()).toMatchObject({ error: 'rate limited', reason: 'create_rate' }) // no limit or id echoed
  })

  it('an edit-link guest can rename a page, a view token cannot', async () => {
    const anonId = anon()
    const tok = await mkSpaceTok(await mkSpaceLink('edit'), 'edit', anonId)
    const r = await createAsGuest(tok, { title: 'Untitled' })
    expect(r.statusCode, r.body).toBe(201)
    const page = r.json() as { id: string }
    createdPages.push(page.id)

    const ren = await app.inject({ method: 'PATCH', url: `/pages/${page.id}`, headers: guestHeaders(tok), payload: { title: 'Named by guest' } })
    expect(ren.statusCode, ren.body).toBe(200)
    expect((ren.json() as { title: string }).title).toBe('Named by guest')
    const [row] = await admin`SELECT title FROM pages WHERE id = ${page.id}`
    expect(row.title).toBe('Named by guest')

    // a view token is rejected by the hook
    const viewTok = await mkSpaceTok(await mkSpaceLink('view'), 'view', anon())
    expect((await app.inject({ method: 'PATCH', url: `/pages/${page.id}`, headers: guestHeaders(viewTok), payload: { title: 'nope' } })).statusCode).toBe(401)
    // nor a page outside its space
    const otherSpace = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `gcpguestb-${Date.now().toString(36)}` })).id
    const foreign = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId: otherSpace, userId: 'dev-user', title: 'foreign' })).id
    createdPages.push(foreign)
    try {
      await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: foreign, subject: 'user:dev-user', createdBy: 'user:dev-user' })
      expect((await app.inject({ method: 'PATCH', url: `/pages/${foreign}`, headers: guestHeaders(tok), payload: { title: 'nope' } })).statusCode).toBe(403)
    } finally {
      await deleteObjectTuples(fgaClient, `space:${otherSpace}`).catch(() => {})
      await admin`DELETE FROM spaces WHERE id = ${otherSpace}`.catch(() => {})
    }
  })

  it('guest caps do not apply to members', async () => {
    await admin`UPDATE tenant_settings SET abuse_create_page_link_max = 1, abuse_create_page_session_max = 1 WHERE tenant_id = ${TENANT}`
    for (let i = 0; i < 2; i++) {
      const r = await app.inject({ method: 'POST', url: `/spaces/${spaceId}/pages`, headers: dev, payload: { title: `member-${i}` } })
      expect(r.statusCode, r.body).toBe(201)
      createdPages.push((r.json() as { id: string }).id)
    }
  })
})

describe('guest attachments', () => {
  async function guestPageAndToken(): Promise<{ pageId: string; tok: string }> {
    const tok = await mkSpaceTok(await mkSpaceLink('edit'), 'edit', anon())
    const r = await createAsGuest(tok, { title: 'attach target' })
    expect(r.statusCode, r.body).toBe(201)
    const pageId = (r.json() as { id: string }).id
    createdPages.push(pageId)
    return { pageId, tok }
  }
  const presign = (tok: string, pageId: string) =>
    app.inject({ method: 'POST', url: `/spaces/${spaceId}/pages/${pageId}/attachments/presign`, headers: guestHeaders(tok), payload: { filename: 'note.txt', contentType: 'text/plain' } })

  it('an edit-link guest can presign, upload and confirm', async () => {
    const { pageId, tok } = await guestPageAndToken()
    const pre = await presign(tok, pageId)
    expect(pre.statusCode, pre.body).toBe(201)
    const { attachmentId, uploadUrl } = pre.json() as { attachmentId: string; uploadUrl: string }
    expect((await fetch(uploadUrl, { method: 'PUT', body: 'guest bytes', headers: { 'Content-Type': 'text/plain' } })).ok).toBe(true)
    const conf = await app.inject({ method: 'POST', url: `/attachments/${attachmentId}/confirm`, headers: { host: HOST, authorization: `Bearer ${tok}` } })
    expect(conf.statusCode, conf.body).toBe(200)
    expect((conf.json() as { sizeBytes: number }).sizeBytes).toBe(Buffer.byteLength('guest bytes'))
  })

  // Page-link guests are not told the space, so they presign by page id. Same authz.
  it('an edit-link guest presigns by page id alone (no space in the path)', async () => {
    const { pageId, tok } = await guestPageAndToken()
    const pre = await app.inject({ method: 'POST', url: `/pages/${pageId}/attachments/presign`, headers: guestHeaders(tok), payload: { filename: 'shot.png', contentType: 'image/png' } })
    expect(pre.statusCode, pre.body).toBe(201)
    expect((pre.json() as { uploadUrl: string }).uploadUrl).toMatch(/^https?:/)
  })

  it('a view-link guest cannot presign by page id (401)', async () => {
    const viewTok = await mkSpaceTok(await mkSpaceLink('view'), 'view', anon())
    const pre = await app.inject({ method: 'POST', url: `/pages/${seedPageId}/attachments/presign`, headers: guestHeaders(viewTok), payload: { filename: 'shot.png', contentType: 'image/png' } })
    expect(pre.statusCode).toBe(401)
  })

  it('a view-link guest cannot presign (401)', async () => {
    const viewTok = await mkSpaceTok(await mkSpaceLink('view'), 'view', anon())
    const r = await app.inject({ method: 'POST', url: `/spaces/${spaceId}/pages/${seedPageId}/attachments/presign`, headers: guestHeaders(viewTok), payload: { filename: 'x.txt', contentType: 'text/plain' } })
    expect(r.statusCode).toBe(401)
  })

  it('the attachment count cap returns 429 at presign', async () => {
    const { pageId, tok } = await guestPageAndToken()
    await admin`UPDATE tenant_settings SET abuse_attach_count_link_max = 1 WHERE tenant_id = ${TENANT}`
    expect((await presign(tok, pageId)).statusCode).toBe(201)
    const second = await presign(tok, pageId)
    expect(second.statusCode).toBe(429)
    expect(second.json()).toMatchObject({ error: 'rate limited', reason: 'attach_rate' })
  })

  it('returns 413 at confirm past the size cap and drops the row, while members are uncapped', async () => {
    const { pageId, tok } = await guestPageAndToken()
    await admin`UPDATE tenant_settings SET abuse_attach_guest_max_bytes = 4 WHERE tenant_id = ${TENANT}`
    const pre = await presign(tok, pageId)
    expect(pre.statusCode).toBe(201)
    const { attachmentId, uploadUrl } = pre.json() as { attachmentId: string; uploadUrl: string }
    expect((await fetch(uploadUrl, { method: 'PUT', body: 'way more than four bytes', headers: { 'Content-Type': 'text/plain' } })).ok).toBe(true)
    const conf = await app.inject({ method: 'POST', url: `/attachments/${attachmentId}/confirm`, headers: { host: HOST, authorization: `Bearer ${tok}` } })
    expect(conf.statusCode).toBe(413)
    const rows = await admin`SELECT 1 FROM attachments WHERE id = ${attachmentId}`
    expect(rows.length).toBe(0) // no row left

    // the same size is fine for a member
    const mp = await app.inject({ method: 'POST', url: `/spaces/${spaceId}/pages/${seedPageId}/attachments/presign`, headers: dev, payload: { filename: 'm.txt', contentType: 'text/plain' } })
    expect(mp.statusCode, mp.body).toBe(201)
    const m = mp.json() as { attachmentId: string; uploadUrl: string }
    expect((await fetch(m.uploadUrl, { method: 'PUT', body: 'way more than four bytes', headers: { 'Content-Type': 'text/plain' } })).ok).toBe(true)
    const mconf = await app.inject({ method: 'POST', url: `/attachments/${m.attachmentId}/confirm`, headers: { host: HOST, authorization: 'Bearer dev-token' } })
    expect(mconf.statusCode, mconf.body).toBe(200)
    await admin`DELETE FROM attachments WHERE id = ${m.attachmentId}`.catch(() => {})
  })
})
