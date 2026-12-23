// A guest with a folder view or edit link reaches the folder's published descendants over HTTP, but
// not drafts or unrelated pages, and loses everything on revocation. OpenFGA decides access.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const SA = 'pflink-space'
const FOLDER = 'pflink-folder'   // published folder, the share-link's resource
const CHILD = 'pflink-child'     // published child under FOLDER → the guest must read it (through the cascade)
const DRAFT = 'pflink-draft'     // unpublished child → stays 404 (draft gate)
const OTHER = 'pflink-other'     // published page in the same space, unrelated to the link → uniform 404
const LINK = 'pflink-folder-link'
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }

let app: FastifyInstance
let folderAuth = ''

// The folder link grant plus page#parent edges and `published` marker pairs. Drafts have no pair.
const publishedPair = (id: string) => [
  { user: 'user:*', relation: 'published', object: `page:${id}` },
  { user: 'share_link:*', relation: 'published', object: `page:${id}` },
]
const base = [
  { user: `share_link:${LINK}`, relation: 'view_direct', object: `page:${FOLDER}` },
  { user: `page:${FOLDER}`, relation: 'parent', object: `page:${CHILD}` },
  { user: `page:${FOLDER}`, relation: 'parent', object: `page:${DRAFT}` },
  { user: `space:${SA}`, relation: 'space', object: `page:${FOLDER}` },
  { user: `space:${SA}`, relation: 'space', object: `page:${CHILD}` },
  { user: `space:${SA}`, relation: 'space', object: `page:${OTHER}` },
  ...publishedPair(FOLDER),
  ...publishedPair(CHILD),
  ...publishedPair(OTHER),
]

const read = (id: string, auth: string) =>
  app.inject({ method: 'GET', url: `/pages/${id}/published`, headers: { host: 'dev.localhost', authorization: auth } })

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${SA}, ${TENANT}, 'pflink') ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title, published_md, published_at) VALUES (${FOLDER}, ${TENANT}, ${SA}, 'Folder', 'folder body', now()) ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, parent_id, title, published_md, published_at) VALUES (${CHILD}, ${TENANT}, ${SA}, ${FOLDER}, 'Child', 'child body', now()) ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, parent_id, title) VALUES (${DRAFT}, ${TENANT}, ${SA}, ${FOLDER}, 'Draft') ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title, published_md, published_at) VALUES (${OTHER}, ${TENANT}, ${SA}, 'Other', 'other body', now()) ON CONFLICT (id) DO NOTHING`
  await writeTuples(fgaClient, base)
  folderAuth = `Bearer ${await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: LINK, resource: { type: 'page', id: FOLDER }, capability: 'view' })}`
})

afterAll(async () => {
  await app.close()
  await deleteTuples(fgaClient, base).catch(() => {})
  await admin`DELETE FROM pages WHERE id IN (${FOLDER}, ${CHILD}, ${DRAFT}, ${OTHER})`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${SA}`.catch(() => {})
  await admin.end()
  await pool.end()
})

describe('folder-link guest HTTP read', () => {
  it('reads the folder itself', async () => {
    const res = await read(FOLDER, folderAuth)
    expect(res.statusCode).toBe(200)
  })

  it('reads a published child through the folder cascade', async () => {
    const res = await read(CHILD, folderAuth)
    expect(res.statusCode).toBe(200)
    expect(JSON.stringify(res.json())).toContain('child body')
  })

  it('an unpublished child is a 404', async () => {
    const res = await read(DRAFT, folderAuth)
    expect(res.statusCode).toBe(404)
  })

  it('an unrelated page in the same space is a 404', async () => {
    const res = await read(OTHER, folderAuth)
    expect(res.statusCode).toBe(404)
  })

  it('revoking the folder tuple cuts off the whole subtree', async () => {
    await deleteTuples(fgaClient, [{ user: `share_link:${LINK}`, relation: 'view_direct', object: `page:${FOLDER}` }])
    try {
      expect((await read(FOLDER, folderAuth)).statusCode).toBe(404)
      expect((await read(CHILD, folderAuth)).statusCode).toBe(404)
    } finally {
      await writeTuples(fgaClient, [{ user: `share_link:${LINK}`, relation: 'view_direct', object: `page:${FOLDER}` }])
    }
  })

  it('an edit folder link can act on a published descendant, not a draft', async () => {
    // `edit_direct` cascades through `edit_from_parent` and requires `published` (model.fga).
    const editAuth = `Bearer ${await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: 'pflink-edit-link', resource: { type: 'page', id: FOLDER }, capability: 'edit' })}`
    const editTuple = [{ user: 'share_link:pflink-edit-link', relation: 'edit_direct', object: `page:${FOLDER}` }]
    await writeTuples(fgaClient, editTuple)
    try {
      const pub = await app.inject({ method: 'POST', url: `/pages/${CHILD}/publish`, headers: { host: 'dev.localhost', authorization: editAuth } })
      expect(pub.statusCode).toBe(200) // published child: publish succeeds
      const draft = await app.inject({ method: 'POST', url: `/pages/${DRAFT}/publish`, headers: { host: 'dev.localhost', authorization: editAuth } })
      expect(draft.statusCode).toBe(403) // draft child: denied
    } finally {
      await deleteTuples(fgaClient, editTuple).catch(() => {})
    }
  })

  it('a direct child link and a space link still work', async () => {
    const direct = `Bearer ${await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: 'pflink-direct', resource: { type: 'page', id: CHILD }, capability: 'view' })}`
    const space = `Bearer ${await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: 'pflink-space-link', resource: { type: 'space', id: SA }, capability: 'view' })}`
    const extra = [
      { user: 'share_link:pflink-direct', relation: 'view_direct', object: `page:${CHILD}` },
      { user: 'share_link:pflink-space-link', relation: 'viewer', object: `space:${SA}` },
    ]
    await writeTuples(fgaClient, extra)
    try {
      expect((await read(CHILD, direct)).statusCode).toBe(200)
      expect((await read(CHILD, space)).statusCode).toBe(200)
      expect((await read(OTHER, space)).statusCode).toBe(200) // a space link spans the space
    } finally {
      await deleteTuples(fgaClient, extra).catch(() => {})
    }
  })
})
