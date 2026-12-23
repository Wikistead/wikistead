import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { createSpace } from '../routes/spaces.js'
import { createPage, publishPage, setPagePublic, setPagePrivate, grantPageAccess, getTitleDictionary, getExcerpt } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 3600 }
const RUN = Date.now().toString(36)
const T_PUBLIC = `Dict Public Title ${RUN}`
const T_SHARED = `Dict Shared Title ${RUN}`
const T_PRIVATE = `Dict Private Title ${RUN}`
const ydoc = (text: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, text); return d })()))

let app: FastifyInstance
let db: TenantDb
let spaceId: string, pubId: string, sharedId: string, privId: string, linkId: string

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `dict-space-${RUN}` })).id
  const mk = async (title: string) => (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: 'dev-user', title })).id
  pubId = await mk(T_PUBLIC)
  sharedId = await mk(T_SHARED)
  privId = await mk(T_PRIVATE)
  // publish PUB and shared (public pages must be published, and the guest list is published-only too)
  for (const id of [pubId, sharedId]) {
    await admin`UPDATE pages SET ydoc = ${ydoc(`# body of ${id}\n\nexcerpt text for ${id}`)} WHERE id = ${id}`
    await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: id, subject: 'user:dev-user', createdBy: 'user:dev-user' })
  }
  await setPagePublic(db, fgaClient, app.searchDriver, { pageId: pubId, tenantId: TENANT, userId: 'dev-user' })
  await setPagePrivate(db, fgaClient, app.searchDriver, { pageId: privId, tenantId: TENANT, userId: 'dev-user' })
  // a view share link on the shared (non-public) page
  const r = await app.inject({
    method: 'POST', url: '/share-links',
    headers: { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' },
    payload: { resource: { type: 'page', id: sharedId }, capability: 'view', expiresInSeconds: null },
  })
  linkId = (r.json() as { id: string }).id
}, 30_000)

afterAll(async () => {
  for (const id of [pubId, sharedId, privId]) {
    await app.searchDriver.deleteDoc(id).catch(() => {})
    await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
  }
  await admin`DELETE FROM share_links WHERE resource_id = ${sharedId}`.catch(() => {})
  await admin`DELETE FROM revisions WHERE page_id IN (${pubId}, ${sharedId})`.catch(() => {})
  await admin`DELETE FROM search_outbox WHERE page_id IN (${pubId}, ${sharedId}, ${privId})`.catch(() => {})
  await admin`DELETE FROM pages WHERE id IN (${pubId}, ${sharedId}, ${privId})`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
  await deleteObjectTuples(fgaClient, `space:${spaceId}`).catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
}, 30_000)

const titles = (r: { entries: { id: string; title: string }[] }) => r.entries.map((e) => e.title)

describe('title dictionary viewer scope', () => {
  it('shows the creator all three titles', async () => {
    const r = await getTitleDictionary(db, fgaClient, { subject: 'user:dev-user' })
    expect(titles(r)).toEqual(expect.arrayContaining([T_PUBLIC, T_SHARED, T_PRIVATE]))
    expect(r.capped).toBe(false)
  })

  it('hides the private title from another member until view is granted', async () => {
    const before = await getTitleDictionary(db, fgaClient, { subject: 'user:dict-other' })
    expect(titles(before)).not.toContain(T_PRIVATE)
    // the result must follow the FGA state
    await grantPageAccess(db, fgaClient, app.searchDriver, { pageId: privId, tenantId: TENANT, userId: 'dev-user', grantee: 'user:dict-other', relation: 'view' })
    try {
      const after = await getTitleDictionary(db, fgaClient, { subject: 'user:dict-other' })
      expect(titles(after)).toContain(T_PRIVATE)
    } finally {
      // clean up before the guest tests below
      await fgaClient.write({ deletes: [{ user: 'user:dict-other', relation: 'view_direct', object: `page:${privId}` }] }).catch(() => {})
    }
  })

  it('gives guests only public titles, not their own shared page', async () => {
    const r = await getTitleDictionary(db, fgaClient, { subject: `share_link:${linkId}` })
    const t = titles(r)
    expect(t).toContain(T_PUBLIC) // public and published: present
    expect(t).not.toContain(T_SHARED) // viewable by the guest but not public: absent
    expect(t).not.toContain(T_PRIVATE)
  })

  it('serves the guest dictionary over HTTP', async () => {
    const tok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: linkId, resource: { type: 'page', id: sharedId }, capability: 'view' })
    // the first request returns empty and fills in the background, so poll
    let t: string[] | null = null
    for (let i = 0; i < 150; i++) {
      const res = await app.inject({ method: 'GET', url: `/pages/${sharedId}/title-dictionary`, headers: { host: 'dev.localhost', authorization: `Bearer ${tok}` } })
      expect(res.statusCode).toBe(200)
      const j = res.json() as { entries: { id: string; title: string }[]; degraded?: boolean }
      if (!j.degraded) { t = titles(j); break }
      await new Promise((r) => setTimeout(r, 200))
    }
    expect(t, 'guest dictionary should be filled').not.toBeNull()
    expect(t!).toContain(T_PUBLIC)
    expect(t!).not.toContain(T_SHARED)
  })
})

describe('excerpt', () => {
  it('returns the title and published excerpt to a viewer', async () => {
    const r = await getExcerpt(db, fgaClient, { pageId: pubId, subject: 'user:dev-user' })
    expect(r.title).toBe(T_PUBLIC)
    expect(r.excerpt).toContain('excerpt text')
  })

  // The hover card shows the space name to members. The guest caller never requests it.
  it('includes the space name only when requested', async () => {
    const member = await getExcerpt(db, fgaClient, { pageId: pubId, subject: 'user:dev-user', includeSpace: true })
    const [sp] = await admin<{ name: string }[]>`SELECT s.name FROM spaces s JOIN pages p ON p.space_id = s.id WHERE p.id = ${pubId}`
    expect(member.space).toBe(sp!.name)
    const guestShaped = await getExcerpt(db, fgaClient, { pageId: pubId, subject: 'user:dev-user' })
    expect(guestShaped.space).toBeNull()
  })

  // Over HTTP, a view-link guest gets the title but not the space name (includeSpace is for members).
  it('a guest over HTTP gets the excerpt without the space name', async () => {
    const tok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: linkId, resource: { type: 'page', id: sharedId }, capability: 'view' })
    const res = await app.inject({ method: 'GET', url: `/pages/${sharedId}/excerpt`, headers: { host: 'dev.localhost', authorization: `Bearer ${tok}` } })
    expect(res.statusCode).toBe(200)
    const j = res.json() as { title: string; space: string | null }
    expect(j.title).toBe(T_SHARED)
    expect(j.space).toBeNull()
  })

  it('returns a null excerpt for an unpublished page', async () => {
    const r = await getExcerpt(db, fgaClient, { pageId: privId, subject: 'user:dev-user' })
    expect(r.title).toBe(T_PRIVATE)
    expect(r.excerpt).toBeNull()
  })

  it('returns the same 404 for denied and missing pages', async () => {
    const errOf = async (pageId: string, subject: string) => {
      try { await getExcerpt(db, fgaClient, { pageId, subject }) } catch (e) {
        const err = e as Error & { statusCode?: number }
        return { statusCode: err.statusCode, message: err.message }
      }
      return null
    }
    const denied = await errOf(privId, 'user:dict-nobody') // exists but is hidden from them
    const missing = await errOf('00000000-0000-0000-0000-000000000000', 'user:dict-nobody') // absent
    expect(denied).not.toBeNull()
    expect(denied).toEqual(missing) // same status and message
  })
})
