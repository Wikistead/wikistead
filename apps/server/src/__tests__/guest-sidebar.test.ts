import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const SPACE = 'gsbar-space'
const PUB = 'gsbar-published'    // published, in space, guest-viewable → in the tree
const DRAFT = 'gsbar-draft'      // in space but never published (no page#space) → hidden
const PRIV = 'gsbar-private'     // published but private (pair-marked) → hidden
const SPACE_LINK = 'gsbar-space-link'
const EDIT_LINK = 'gsbar-edit-link'      // a space edit link (space#editor, as share-links.ts writes it)
const EDIT_LINK_TB = 'gsbar-edit-link-tb'   // a time-bounded edit link still in date → visible
const EDIT_LINK_EXP = 'gsbar-edit-link-exp' // a time-bounded edit link past its expiry → hidden
const PAGE_LINK = 'gsbar-page-link'
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }
// Both expiries, so the `non_expired` condition is checked in each direction with the route's time.
const FUTURE_EXPIRY = new Date(Date.now() + 60 * 60 * 1000).toISOString()
const PAST_EXPIRY = new Date(Date.now() - 60 * 60 * 1000).toISOString()

let app: FastifyInstance

const tuples = [
  { user: `share_link:${SPACE_LINK}`, relation: 'viewer', object: `space:${SPACE}` },
  // The edit link writes only `editor`. View comes through the page-level chain, so the guest tree
  // must list the same pages as a view link.
  { user: `share_link:${EDIT_LINK}`, relation: 'editor', object: `space:${SPACE}` },
  // Time-bounded links use the `non_expired` condition, which needs `current_time` from the route.
  { user: `share_link:${EDIT_LINK_TB}`, relation: 'editor', object: `space:${SPACE}`, condition: { name: 'non_expired', context: { expires_at: FUTURE_EXPIRY } } },
  { user: `share_link:${EDIT_LINK_EXP}`, relation: 'editor', object: `space:${SPACE}`, condition: { name: 'non_expired', context: { expires_at: PAST_EXPIRY } } },
  { user: `space:${SPACE}`, relation: 'space', object: `page:${PUB}` },
  { user: `space:${SPACE}`, relation: 'space', object: `page:${PRIV}` },
  // The draft has no page#space tuple: that is what "unpublished" means for space inheritance.
  { user: 'user:*', relation: 'private', object: `page:${PRIV}` },
  { user: 'share_link:*', relation: 'private', object: `page:${PRIV}` },
]

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${SPACE}, ${TENANT}, 'gsbar') ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title, published_md, published_at) VALUES (${PUB}, ${TENANT}, ${SPACE}, 'Published', 'body', now()) ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title, published_md, published_at) VALUES (${DRAFT}, ${TENANT}, ${SPACE}, 'Draft', NULL, NULL) ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title, published_md, published_at) VALUES (${PRIV}, ${TENANT}, ${SPACE}, 'Private', 'secret', now()) ON CONFLICT (id) DO NOTHING`
  await writeTuples(fgaClient, tuples)
}, 60_000)

afterAll(async () => {
  await app.close()
  await deleteTuples(fgaClient, tuples).catch(() => {})
  await admin`DELETE FROM pages WHERE id IN (${PUB}, ${DRAFT}, ${PRIV})`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${SPACE}`.catch(() => {})
  await admin.end()
  await pool.end()
}, 60_000)

describe('guest sidebar capability boundary', () => {
  it('a space-link guest tree lists the published page but not the draft or private page', async () => {
    const tok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: SPACE_LINK, resource: { type: 'space', id: SPACE }, capability: 'view' })
    const res = await app.inject({ method: 'GET', url: `/spaces/${SPACE}/pages`, headers: { host: 'dev.localhost', authorization: `Bearer ${tok}` } })
    expect(res.statusCode).toBe(200)
    const ids = (res.json() as { pages: { id: string }[] }).pages.map((p) => p.id)
    expect(ids).toContain(PUB)
    expect(ids).not.toContain(DRAFT) // unpublished: no page#space → not view-inherited
    expect(ids).not.toContain(PRIV) // private: pair marker cuts the space-viewer inheritance for the guest
  })

  it('a space edit link lists the same tree as a view link', async () => {
    // Edit implies view, so the published-page set must be identical.
    const tok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: EDIT_LINK, resource: { type: 'space', id: SPACE }, capability: 'edit' })
    const res = await app.inject({ method: 'GET', url: `/spaces/${SPACE}/pages`, headers: { host: 'dev.localhost', authorization: `Bearer ${tok}` } })
    expect(res.statusCode).toBe(200)
    const ids = (res.json() as { pages: { id: string }[] }).pages.map((p) => p.id)
    expect(ids).toContain(PUB)       // the edit link can view the published page → it must appear
    expect(ids).not.toContain(DRAFT) // still no draft leak
    expect(ids).not.toContain(PRIV)  // still no private leak
  })

  it('an unexpired time-bounded edit link lists the tree', async () => {
    // Resolves only if the route's current_time reaches the batch view check.
    const tok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: EDIT_LINK_TB, resource: { type: 'space', id: SPACE }, capability: 'edit' })
    const res = await app.inject({ method: 'GET', url: `/spaces/${SPACE}/pages`, headers: { host: 'dev.localhost', authorization: `Bearer ${tok}` } })
    expect(res.statusCode).toBe(200)
    expect((res.json() as { pages: { id: string }[] }).pages.map((p) => p.id)).toContain(PUB)
  })

  it('an expired edit link lists nothing', async () => {
    // Same shape as the case above, past expiry.
    const tok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: EDIT_LINK_EXP, resource: { type: 'space', id: SPACE }, capability: 'edit' })
    const res = await app.inject({ method: 'GET', url: `/spaces/${SPACE}/pages`, headers: { host: 'dev.localhost', authorization: `Bearer ${tok}` } })
    expect(res.statusCode).toBe(200)
    expect((res.json() as { pages: { id: string }[] }).pages.map((p) => p.id)).not.toContain(PUB)
  })

  it('a page-scoped guest link gets 403 on the space tree', async () => {
    // A page link must not be able to enumerate the space.
    const tok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: PAGE_LINK, resource: { type: 'page', id: PUB }, capability: 'view' })
    const res = await app.inject({ method: 'GET', url: `/spaces/${SPACE}/pages`, headers: { host: 'dev.localhost', authorization: `Bearer ${tok}` } })
    expect(res.statusCode).toBe(403)
  })
})

describe('guest space header (GET /spaces/:id/info)', () => {
  it('a space-link guest gets only the space name and icon', async () => {
    const tok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: SPACE_LINK, resource: { type: 'space', id: SPACE }, capability: 'view' })
    const res = await app.inject({ method: 'GET', url: `/spaces/${SPACE}/info`, headers: { host: 'dev.localhost', authorization: `Bearer ${tok}` } })
    expect(res.statusCode).toBe(200)
    const body = res.json() as Record<string, unknown>
    expect(body.name).toBe('gsbar')
    expect(body.iconImageUrl).toBeNull() // no uploaded icon → null (client falls back to an initials chip)
    // homePageId is view-gated: null because this space has no viewable home.
    expect(body.homePageId).toBeNull()
    expect(Object.keys(body).sort()).toEqual(['homePageId', 'iconImageUrl', 'name']) // no other field leaks
  })

  it('a page-scoped guest link cannot read the space header', async () => {
    const tok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: PAGE_LINK, resource: { type: 'page', id: PUB }, capability: 'view' })
    const res = await app.inject({ method: 'GET', url: `/spaces/${SPACE}/info`, headers: { host: 'dev.localhost', authorization: `Bearer ${tok}` } })
    expect(res.statusCode).toBe(403)
  })
})
