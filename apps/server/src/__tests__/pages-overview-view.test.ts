// The space "Pages" overview requires space manage, but still filters each row by page view, so private,
// restricted and draft titles are not shown to the manager. Others get 404.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { provisionTenant } from '../auth/provisioning.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { ensureMembers } from './helpers/membership.js'
import { createSpace, deleteSpace, grantSpaceAccess } from '../routes/spaces.js'
import { createPage, publishPage, setPagePrivate, restrictPageAccess } from '../routes/pages.js'
import { createShareLink } from '../routes/share-links.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 3600 }
const STAMP = Date.now().toString(36)
const SLUG_A = `toverviewa-${STAMP}`
const SLUG_B = `toverviewb-${STAMP}`
const OWNER = `ovfix-owner-${STAMP}`   // tenant A admin who creates the space and most pages
const MGR = `ovfix-mgr-${STAMP}` // space manager by direct grant with no tenant admin role
const AUTHOR = `ovfix-author-${STAMP}` // space editor who leaves a draft
const MEMBER = `ovfix-member-${STAMP}` // space viewer
const OTHER = `ovfix-other-${STAMP}` // tenant B admin

let app: FastifyInstance
let tenantA: string
let tenantB: string
let dbA: TenantDb
let dbB: TenantDb
let spaceId: string
let spaceB: string
let guestTok: string
const visible: string[] = []   // pages MGR can open
const hidden: Record<string, string> = {} // label → page id MGR cannot open

const asMember = async (tenantId: string, slug: string, sub: string) =>
  ({ host: `${slug}.localhost`, cookie: `${SESSION_COOKIE}=${await createSession(app.valkey, { tenantId, sub })}` })
const overview = (headers: Record<string, string>, space: string, qs = '') =>
  app.inject({ method: 'GET', url: `/spaces/${space}/pages-overview${qs}`, headers })

// Walk every page of the overview with a small limit. Return the ids and the size of each page.
async function walk(headers: Record<string, string>, limit: number): Promise<{ ids: string[]; sizes: number[]; titles: string[] }> {
  const ids: string[] = []; const sizes: number[] = []; const titles: string[] = []
  let cursor: string | null = null
  for (let i = 0; i < 100; i++) {
    const r = await overview(headers, spaceId, `?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
    expect(r.statusCode).toBe(200)
    const body = r.json() as { items: { id: string; title: string }[]; nextCursor: string | null }
    sizes.push(body.items.length)
    for (const it of body.items) { ids.push(it.id); titles.push(it.title) }
    cursor = body.nextCursor
    if (!cursor) return { ids, sizes, titles }
  }
  throw new Error('overview walk did not terminate')
}

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  ;({ tenantId: tenantA } = await provisionTenant(fgaClient, { slug: SLUG_A, plan: 'business', admin: { sub: OWNER } }))
  ;({ tenantId: tenantB } = await provisionTenant(fgaClient, { slug: SLUG_B, plan: 'business', admin: { sub: OTHER } }))
  for (const sub of [MGR, AUTHOR, MEMBER]) {
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenantA}, ${sub}, ${`${sub}@example.test`}, 'member')`
  }
  await ensureMembers(tenantA, [MGR, AUTHOR, MEMBER])
  dbA = await acquireTenantDb(asTenant(tenantA))
  dbB = await acquireTenantDb(asTenant(tenantB))

  spaceId = (await createSpace(dbA, fgaClient, { tenantId: tenantA, userId: OWNER, plan: 'business', name: `ovfix-${STAMP}` })).id
  spaceB = (await createSpace(dbB, fgaClient, { tenantId: tenantB, userId: OTHER, plan: 'business', name: `ovfixb-${STAMP}` })).id
  const grant = (sub: string, capability: string) =>
    grantSpaceAccess(dbA, fgaClient, app.searchDriver, { spaceId, tenantId: tenantA, userId: OWNER, grantee: `user:${sub}`, capability })
  await grant(MGR, 'manage')
  await grant(AUTHOR, 'edit')
  await grant(MEMBER, 'view')

  const mk = async (title: string, userId = OWNER, parentId: string | null = null, publish = true) => {
    const id = (await createPage(dbA, fgaClient, app.searchDriver, { tenantId: tenantA, spaceId, userId, title, parentId })).id
    if (publish) await publishPage(dbA, fgaClient, app.searchDriver, app.storageDriver, { pageId: id, subject: `user:${userId}`, createdBy: `user:${userId}` })
    return id
  }
  // Interleave hidden and visible pages so a small `limit` crosses hidden runs (paging must not stall).
  visible.push(await mk('ovfix open one'))
  hidden.private = await mk('ovfix SECRET private title')
  hidden.privateFolder = await mk('ovfix SECRET private folder')
  hidden.privateChild = await mk('ovfix SECRET child of private folder', OWNER, hidden.privateFolder)
  visible.push(await mk('ovfix open two'))
  hidden.restricted = await mk('ovfix SECRET restricted title')
  hidden.draft = await mk('ovfix SECRET someone else draft', AUTHOR, null, false)
  visible.push(await mk('ovfix open three'))
  await setPagePrivate(dbA, fgaClient, app.searchDriver, { pageId: hidden.private, tenantId: tenantA, userId: OWNER })
  await setPagePrivate(dbA, fgaClient, app.searchDriver, { pageId: hidden.privateFolder, tenantId: tenantA, userId: OWNER })
  await restrictPageAccess(dbA, fgaClient, app.searchDriver, { pageId: hidden.restricted, tenantId: tenantA, userId: OWNER, principal: `user:${MGR}` })

  const link = await createShareLink(dbA, fgaClient, { tenantId: tenantA, plan: 'business', userId: OWNER, resource: { type: 'space', id: spaceId }, capability: 'view', expiresInSeconds: null })
  guestTok = await mintGuestToken(guestCfg, { tenantId: tenantA, shareLinkId: (link as { id: string }).id, resource: { type: 'space', id: spaceId }, capability: 'view', anonId: 'anon:2074ovguest01' })
}, 60_000)

afterAll(async () => {
  await deleteSpace(dbA, fgaClient, app.searchDriver, { tenantId: tenantA, spaceId, userId: OWNER }).catch(() => {})
  await deleteSpace(dbB, fgaClient, app.searchDriver, { tenantId: tenantB, spaceId: spaceB, userId: OTHER }).catch(() => {})
  for (const t of [tenantA, tenantB]) {
    await admin`DELETE FROM share_links WHERE tenant_id = ${t}`.catch(() => {})
    await admin`DELETE FROM members WHERE tenant_id = ${t}`.catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${t}`.catch(() => {})
  }
  await dbA?.release(); await dbB?.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 60_000)

describe('the pages overview lists only pages the caller can open', () => {
  it('MGR manages the space but cannot view the hidden pages', async () => {
    expect(await check(fgaClient, `user:${MGR}`, 'manage', { type: 'space', id: spaceId })).toBe(true)
    for (const [label, id] of Object.entries(hidden)) {
      expect(await check(fgaClient, `user:${MGR}`, 'view', { type: 'page', id }), label).toBe(false)
    }
    for (const id of visible) expect(await check(fgaClient, `user:${MGR}`, 'view', { type: 'page', id })).toBe(true)
  })

  it('a space manager sees the open pages and none of the private / restricted / draft titles', async () => {
    const r = await overview(await asMember(tenantA, SLUG_A, MGR), spaceId)
    expect(r.statusCode).toBe(200)
    const body = r.json() as { items: { id: string; title: string }[] }
    const ids = body.items.map((i) => i.id)
    for (const id of visible) expect(ids).toContain(id)
    for (const [label, id] of Object.entries(hidden)) expect(ids, label).not.toContain(id)
    expect(r.body).not.toContain('SECRET')
  })

  it('the title search does not reach a hidden page either', async () => {
    const r = await overview(await asMember(tenantA, SLUG_A, MGR), spaceId, '?q=SECRET')
    expect(r.statusCode).toBe(200)
    expect((r.json() as { items: unknown[] }).items).toEqual([])
  })

  it('limit=1 pages through every visible page without empty pages', async () => {
    const { ids, sizes } = await walk(await asMember(tenantA, SLUG_A, MGR), 1)
    expect(ids.sort()).toEqual([...visible].sort())
    // only the last page may be empty, so infinite scroll does not stop early
    expect(sizes.slice(0, -1).every((n) => n === 1)).toBe(true)
  })

  it('the owner sees what they can open, but not another member\'s draft', async () => {
    const r = await overview(await asMember(tenantA, SLUG_A, OWNER), spaceId)
    expect(r.statusCode).toBe(200)
    const ids = (r.json() as { items: { id: string }[] }).items.map((i) => i.id)
    for (const id of [...visible, hidden.private!, hidden.privateFolder!, hidden.privateChild!, hidden.restricted!]) expect(ids).toContain(id)
    expect(ids).not.toContain(hidden.draft)
  })

  it('a guest token (space share link) is rejected', async () => {
    const r = await overview({ host: `${SLUG_A}.localhost`, authorization: `Bearer ${guestTok}` }, spaceId)
    expect(r.statusCode).toBe(401)
    expect(r.body).not.toContain('ovfix')
  })
})

describe('a caller who cannot manage gets 404', () => {
  it('a plain space member (view only) → 404, no rows', async () => {
    const r = await overview(await asMember(tenantA, SLUG_A, MEMBER), spaceId)
    expect(r.statusCode).toBe(404)
    expect(r.body).not.toContain('ovfix')
  })

  it('another workspace\'s admin gets 404 and no rows', async () => {
    const r = await overview(await asMember(tenantB, SLUG_B, OTHER), spaceId)
    expect(r.statusCode).toBe(404)
    expect(r.body).not.toContain('ovfix')
  })

  it('a missing space responds like one the caller cannot manage', async () => {
    const headers = await asMember(tenantA, SLUG_A, MEMBER)
    const real = await overview(headers, spaceId)
    const none = await overview(headers, '00000000-0000-4000-8000-000000000000')
    expect(none.statusCode).toBe(real.statusCode)
    expect(none.body).toBe(real.body)
  })
})

