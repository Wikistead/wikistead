import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples } from '@wikistead/authz'
import { mintGuestToken, verifyGuestToken } from '@wikistead/auth'
import { createSpace } from '../routes/spaces.js'
import { createPage, publishPage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 3600 }
const WORD = `guestbody${Date.now().toString(36)}`
const ydoc = (text: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, text); return d })()))

let app: FastifyInstance
let db: TenantDb
let spaceId: string, pageA: string, pageB: string, viewLinkId: string, editLinkId: string, viewTok: string, editTok: string
const attA = `gpatta${Date.now().toString(36)}` // attachment on pageA
const attB = `gpattb${Date.now().toString(36)}` // attachment on pageB

const dev = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }
const guestGet = (token: string, pageId: string) =>
  app.inject({ method: 'GET', url: `/pages/${pageId}/published`, headers: { host: 'dev.localhost', authorization: `Bearer ${token}` } })
const guestPublish = (token: string, pageId: string) =>
  app.inject({ method: 'POST', url: `/pages/${pageId}/publish`, headers: { host: 'dev.localhost', authorization: `Bearer ${token}` } })
const download = (token: string, attId: string) =>
  app.inject({ method: 'GET', url: `/attachments/${attId}/download`, headers: { host: 'dev.localhost', authorization: `Bearer ${token}` } })

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: 'guest-pub-space' })).id
  pageA = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'Guest A' })).id
  pageB = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'Guest B' })).id
  // The image is in the body the edit guest publishes below: a view guest sees only published files.
  await admin`UPDATE pages SET ydoc = ${ydoc(`# A\n\n${WORD} body\n\n![a](wks-attachment:${attA})\n`)} WHERE id = ${pageA}`
  // A confirmed attachment on each page. presignGet needs no bytes because only the authorization is under test.
  await admin`INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, s3_key, status, size_bytes, confirmed_at) VALUES
    (${attA}, ${TENANT}, ${pageA}, 'a.png', 'image/png', ${`${TENANT}/gp/${attA}.png`}, 'confirmed', 1, now()),
    (${attB}, ${TENANT}, ${pageB}, 'b.png', 'image/png', ${`${TENANT}/gp/${attB}.png`}, 'confirmed', 1, now())
    ON CONFLICT (id) DO NOTHING`

  const mk = async (capability: 'view' | 'edit') => {
    const r = await app.inject({ method: 'POST', url: '/share-links', headers: dev, payload: { resource: { type: 'page', id: pageA }, capability, expiresInSeconds: null } })
    return (r.json() as { id: string }).id
  }
  viewLinkId = await mk('view')
  editLinkId = await mk('edit')
  viewTok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: viewLinkId, resource: { type: 'page', id: pageA }, capability: 'view' })
  editTok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: editLinkId, resource: { type: 'page', id: pageA }, capability: 'edit' })
}, 30_000)

afterAll(async () => {
  await app.searchDriver.deleteDoc(pageA).catch(() => {})
  await app.searchDriver.deleteDoc(pageB).catch(() => {})
  await deleteObjectTuples(fgaClient, `page:${pageA}`).catch(() => {})
  await deleteObjectTuples(fgaClient, `page:${pageB}`).catch(() => {})
  await admin`DELETE FROM attachments WHERE id IN (${attA}, ${attB})`.catch(() => {})
  await admin`DELETE FROM share_links WHERE resource_id = ${pageA}`.catch(() => {})
  await admin`DELETE FROM revisions WHERE page_id = ${pageA}`.catch(() => {})
  await admin`DELETE FROM search_outbox WHERE page_id IN (${pageA}, ${pageB})`.catch(() => {})
  await admin`DELETE FROM pages WHERE id IN (${pageA}, ${pageB})`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 30_000)

describe('guest published read and publish authorization', () => {
  it('a view token can read but not publish (401)', async () => {
    const read = await guestGet(viewTok, pageA)
    expect(read.statusCode).toBe(200)
    // The published read carries only the title besides the body: no space, creator or member data.
    expect((read.json() as { title?: string }).title).toBe('Guest A')
    expect((await guestPublish(viewTok, pageA)).statusCode).toBe(401) // route needs guest:'edit'
  })

  it('publishPage denies a view link even when called directly', async () => {
    await expect(publishPage(db, fgaClient, app.searchDriver, app.storageDriver, {
      pageId: pageA, subject: `share_link:${viewLinkId}`, createdBy: `guest:${viewLinkId}`,
      context: { current_time: new Date().toISOString() },
    })).rejects.toMatchObject({ statusCode: 403 })
  })

  it('an edit token publishes as anon:<id> and view sees the content', async () => {
    expect((await guestPublish(editTok, pageA)).statusCode).toBe(200)
    const [{ created_by, size_bytes }] = await admin<[{ created_by: string; size_bytes: string | null }]>`SELECT created_by, size_bytes FROM revisions WHERE page_id = ${pageA} ORDER BY created_at DESC LIMIT 1`
    // The revision actor is the token's pseudonymous per-session id. The raw share-link id must not appear.
    const claims = await verifyGuestToken(guestCfg, editTok)
    expect(created_by).toBe(claims.anonId)
    expect(created_by).toMatch(/^anon:[0-9a-f]{12}$/)
    expect(size_bytes).not.toBeNull() // publishPage captures size at write time
    const body = (await guestGet(viewTok, pageA)).json() as { publishedMd: string | null }
    expect(body.publishedMd).toContain(WORD)
  })

  it('a token for page A cannot read or publish page B', async () => {
    // No exact-match pre-check (folder links must reach descendants), so OpenFGA alone decides: the read returns 404
    // and the publish action 403.
    expect((await guestGet(viewTok, pageB)).statusCode).toBe(404)
    expect((await guestPublish(editTok, pageB)).statusCode).toBe(403)
  })

  // Image resolution is gated on page view.
  it('a view token resolves an image on its own page', async () => {
    const r = await download(viewTok, attA)
    expect(r.statusCode).toBe(200)
    expect((r.json() as { downloadUrl: string }).downloadUrl).toMatch(/^https?:\/\//)
  })

  it('a guest token cannot resolve an image on another page', async () => {
    expect((await download(viewTok, attB)).statusCode).toBe(404) // denied downloads return 404, like a missing id
  })

  it('a cross-tenant guest token cannot download images (401)', async () => {
    const forged = await mintGuestToken(guestCfg, { tenantId: 'tenant_acme', shareLinkId: 'x', resource: { type: 'page', id: pageA }, capability: 'view' })
    expect((await download(forged, attA)).statusCode).toBe(401)
  })

  it('members resolve images unchanged', async () => {
    expect((await download('dev-token', attA)).statusCode).toBe(200)
  })

  it('a revoked link is denied read, publish and image download', async () => {
    const devNoBody = { host: 'dev.localhost', authorization: 'Bearer dev-token' } // no content-type (empty DELETE body)
    expect((await app.inject({ method: 'DELETE', url: `/share-links/${editLinkId}`, headers: devNoBody })).statusCode).toBe(204)
    expect((await app.inject({ method: 'DELETE', url: `/share-links/${viewLinkId}`, headers: devNoBody })).statusCode).toBe(204)
    expect((await guestPublish(editTok, pageA)).statusCode).toBe(403) // publish (edit action) → 403
    expect((await guestGet(viewTok, pageA)).statusCode).toBe(404) // revoked read returns 404
    expect((await download(viewTok, attA)).statusCode).toBe(404) // revoked download returns 404
  })

  it('a cross-tenant guest token is rejected (401)', async () => {
    const forged = await mintGuestToken(guestCfg, { tenantId: 'tenant_acme', shareLinkId: 'x', resource: { type: 'page', id: pageA }, capability: 'view' })
    expect((await guestGet(forged, pageA)).statusCode).toBe(401)
  })

  it('a guest token cannot reach a member-only route (401)', async () => {
    const r = await app.inject({ method: 'POST', url: '/spaces', headers: { host: 'dev.localhost', authorization: `Bearer ${editTok}`, 'content-type': 'application/json' }, payload: { name: 'nope' } })
    expect(r.statusCode).toBe(401)
  })
})
