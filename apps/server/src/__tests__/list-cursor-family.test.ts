import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import { createShareLink } from '../routes/share-links.js'
import { sealCursor, openCursor, InvalidCursorError } from '../pagination-cursor.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const N = 5
const LIMIT = 2

let A: PrivateTenant
let B: PrivateTenant
let app: FastifyInstance
let dbA: TenantDb
let spaceId: string
let pageId: string
let pubSpaceId: string
const pubPageIds: string[] = []
const spaceIds: string[] = []
const memberSubs: string[] = []
const seeded: Record<string, string[]> = {}
const publicTuples: { user: string; relation: string; object: string }[] = []

const get = (pt: PrivateTenant, url: string) =>
  app.inject({ method: 'GET', url, headers: pt.AUTH })
const withCursor = (url: string, cursor?: string | null) =>
  cursor ? `${url}${url.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}` : url

beforeAll(async () => {
  A = await privateTenant(admin, 'tlistcura')
  B = await privateTenant(admin, 'tlistcurb')
  dbA = await acquireTenantDb(asTenant(A.id))
  for (const t of [A, B]) {
    await admin`INSERT INTO tenant_settings (tenant_id, public_enabled) VALUES (${t.id}, true)
                ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = true`
  }
  app = await buildApp(); await app.ready()

  // spaces (the roster list): N of them, plus the one the page-scoped lists hang off
  for (let i = 0; i < N; i++) {
    const s = await createSpace(dbA, fgaClient, { tenantId: A.id, userId: 'dev-user', plan: 'business', name: `lcfam-space-${i}-${STAMP}` })
    spaceIds.push(s.id)
  }
  seeded.spaces = [...spaceIds]
  spaceId = spaceIds[0]!
  const pageIds: string[] = []
  for (let i = 0; i < N; i++) {
    pageIds.push((await createPage(dbA, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user', title: `lcfam-page-${i}`, parentId: null })).id)
  }
  pageId = pageIds[0]!
  seeded.branch = pageIds
  seeded.overview = pageIds

  // comments: N threads, each with one live comment, on one page
  seeded.comments = []
  for (let i = 0; i < N; i++) {
    const [th] = await admin<{ id: string }[]>`
      INSERT INTO comment_threads (tenant_id, page_id, created_by) VALUES (${A.id}, ${pageId}, 'dev-user') RETURNING id`
    await admin`INSERT INTO comments (tenant_id, thread_id, body, author_sub, created_at)
                VALUES (${A.id}, ${th!.id}, ${`c${i}`}, 'dev-user', now() - (${i} || ' seconds')::interval)`
    seeded.comments.push(th!.id)
  }
  // revisions
  seeded.revisions = []
  for (let i = 0; i < N; i++) {
    const [r] = await admin<{ id: string }[]>`
      INSERT INTO revisions (tenant_id, page_id, title, ydoc, created_by, created_at)
      VALUES (${A.id}, ${pageId}, ${`rev-${i}`}, '\\x00'::bytea, 'user:dev-user', now() - (${i} || ' seconds')::interval) RETURNING id`
    seeded.revisions.push(r!.id)
  }
  // share links on the page
  seeded.shareLinks = []
  for (let i = 0; i < N; i++) {
    const l = await createShareLink(dbA, fgaClient, { tenantId: A.id, plan: 'business', userId: 'dev-user', resource: { type: 'page', id: pageId }, capability: 'view', expiresInSeconds: null })
    seeded.shareLinks.push((l as { id: string }).id)
  }
  // webhooks
  seeded.webhooks = []
  for (let i = 0; i < N; i++) {
    const [w] = await admin<{ id: string }[]>`
      INSERT INTO webhooks (tenant_id, url, secret_enc, created_by, created_at)
      VALUES (${A.id}, ${`https://example.test/hook-${i}`}, 'x', 'dev-user', now() - (${i} || ' seconds')::interval) RETURNING id`
    seeded.webhooks.push(w!.id)
  }
  // members (dev-user is already seated, so the roster has N + 1)
  seeded.members = ['dev-user']
  for (let i = 0; i < N; i++) {
    const sub = `lcfam-m${i}-${STAMP}`
    memberSubs.push(sub)
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${A.id}, ${sub}, ${`${sub}@example.test`}, 'member')`
    seeded.members.push(sub)
  }
  // invites
  seeded.invites = []
  for (let i = 0; i < N; i++) {
    const [v] = await admin<{ id: string }[]>`
      INSERT INTO invites (tenant_id, email, role, invited_by, token_hash, status, expires_at, created_at)
      VALUES (${A.id}, ${`lcfam-${i}-${STAMP}@example.test`}, 'member', 'dev-user', ${`h-${STAMP}-${i}`}, 'pending',
              now() + interval '30 days', now() - (${i} || ' seconds')::interval) RETURNING id`
    seeded.invites.push(v!.id)
  }
  // custom roles assignable at resource scope
  seeded.roles = []
  for (let i = 0; i < N; i++) {
    const name = `lcfam-role-${i}-${STAMP}`
    await admin`INSERT INTO roles (id, tenant_id, name, capabilities, scope)
                VALUES (${`lcfam-r${i}-${STAMP}`}, ${A.id}, ${name}, ARRAY['view']::text[], 'resource')`
    seeded.roles.push(name)
  }
  // activity: feed events the caller can view, anonymous events for the patrol queue and review queue
  seeded.feed = []
  seeded.patrol = []
  seeded.notifications = []
  for (let i = 0; i < N; i++) {
    const [ev] = await admin<{ id: string }[]>`
      INSERT INTO feed_events (tenant_id, event_type, page_id, space_id, actor, created_at)
      VALUES (${A.id}, 'page.published', ${pageId}, ${spaceId}, ${`anon:fam${i}`}, now() - (${i} || ' seconds')::interval) RETURNING id`
    seeded.feed.push(ev!.id)
    seeded.patrol.push(ev!.id)
    const [n] = await admin<{ id: string }[]>`
      INSERT INTO notifications (tenant_id, member_sub, event_id, created_at)
      VALUES (${A.id}, 'dev-user', ${ev!.id}, now() - (${i} || ' seconds')::interval) RETURNING id`
    seeded.notifications.push(n!.id)
  }
  seeded.reviewQueue = seeded.feed

  // a public space with N published root pages (the anonymous lists)
  pubSpaceId = (await createSpace(dbA, fgaClient, { tenantId: A.id, userId: 'dev-user', plan: 'business', name: `lcfam-pub-${STAMP}` })).id
  publicTuples.push({ user: 'user:*', relation: 'viewer', object: `space:${pubSpaceId}` })
  for (let i = 0; i < N; i++) {
    const p = await createPage(dbA, fgaClient, driver, { tenantId: A.id, spaceId: pubSpaceId, userId: 'dev-user', title: `lcfam-pub-page-${i}`, parentId: null })
    pubPageIds.push(p.id)
    await admin`UPDATE pages SET published_md = 'body', published_at = now() WHERE id = ${p.id}`
    publicTuples.push({ user: `space:${pubSpaceId}`, relation: 'space', object: `page:${p.id}` })
  }
  await writeTuples(fgaClient, publicTuples)
  seeded.publicBranch = pubPageIds
  seeded.publicPages = pubPageIds
}, 300_000)

afterAll(async () => {
  await deleteTuples(fgaClient, publicTuples).catch(() => {})
  for (const id of [...spaceIds, pubSpaceId]) {
    await deleteSpace(dbA, fgaClient, driver, { tenantId: A.id, spaceId: id, userId: 'dev-user' }).catch(() => {})
  }
  await admin`DELETE FROM members WHERE tenant_id = ${A.id} AND sub = ANY(${memberSubs})`.catch(() => {})
  await dbA.release().catch(() => {})
  await app.close()
  await A.dispose().catch(() => {})
  await B.dispose().catch(() => {})
  await pool.end({ timeout: 5 }).catch(() => {})
  await admin.end()
}, 300_000)

interface Walkable {
  name: string
  /** URL without the cursor (it carries `limit`). */
  url: () => string
  /** Where the page's items sit in the body. */
  key: string
  idOf: (item: Record<string, unknown>) => string
  seed: () => string[]
  host?: () => PrivateTenant
}
const byId = (i: Record<string, unknown>) => String(i.id)

const WALKABLE: Walkable[] = [
  { name: 'GET /spaces', url: () => `/spaces?limit=${LIMIT}`, key: 'spaces', idOf: byId, seed: () => seeded.spaces! },
  { name: 'GET /members', url: () => `/members?limit=${LIMIT}`, key: 'members', idOf: (i) => String(i.sub), seed: () => seeded.members! },
  { name: 'GET /members/invites', url: () => `/members/invites?limit=${LIMIT}`, key: 'invites', idOf: byId, seed: () => seeded.invites! },
  { name: 'GET /webhooks', url: () => `/webhooks?limit=${LIMIT}`, key: 'webhooks', idOf: byId, seed: () => seeded.webhooks! },
  { name: 'GET /pages/:id/revisions', url: () => `/pages/${pageId}/revisions?limit=${LIMIT}`, key: 'revisions', idOf: byId, seed: () => seeded.revisions! },
  { name: 'GET /pages/:id/comments', url: () => `/pages/${pageId}/comments?limit=${LIMIT}`, key: 'threads', idOf: byId, seed: () => seeded.comments! },
  { name: 'GET /pages/:id/share-links', url: () => `/pages/${pageId}/share-links?limit=${LIMIT}`, key: 'links', idOf: byId, seed: () => seeded.shareLinks! },
  { name: 'GET /spaces/:id/pages/branch', url: () => `/spaces/${spaceId}/pages/branch?limit=${LIMIT}`, key: 'pages', idOf: byId, seed: () => seeded.branch! },
  { name: 'GET /spaces/:id/pages-overview', url: () => `/spaces/${spaceId}/pages-overview?limit=${LIMIT}`, key: 'items', idOf: byId, seed: () => seeded.overview! },
  { name: 'GET /spaces/:id/assignable-roles', url: () => `/spaces/${spaceId}/assignable-roles?limit=${LIMIT}`, key: 'custom', idOf: (i) => String(i.name), seed: () => seeded.roles! },
  { name: 'GET /pages/:id/assignable-roles', url: () => `/pages/${pageId}/assignable-roles?limit=${LIMIT}`, key: 'custom', idOf: (i) => String(i.name), seed: () => seeded.roles! },
  { name: 'GET /feed', url: () => `/feed?limit=${LIMIT}&spaceId=${spaceId}`, key: 'items', idOf: byId, seed: () => seeded.feed! },
  { name: 'GET /spaces/:id/patrol', url: () => `/spaces/${spaceId}/patrol?limit=${LIMIT}`, key: 'items', idOf: byId, seed: () => seeded.patrol! },
  { name: 'GET /notifications', url: () => `/notifications?limit=${LIMIT}`, key: 'items', idOf: (i) => String(i.notificationId), seed: () => seeded.notifications! },
  { name: 'GET /review-queue', url: () => `/review-queue?limit=${LIMIT}&spaceId=${spaceId}`, key: 'items', idOf: byId, seed: () => seeded.reviewQueue! },
  { name: 'GET /public/spaces/:id/pages/branch', url: () => `/public/spaces/${pubSpaceId}/pages/branch?limit=${LIMIT}`, key: 'pages', idOf: byId, seed: () => seeded.publicBranch! },
  { name: 'GET /public/pages', url: () => `/public/pages?limit=${LIMIT}`, key: 'items', idOf: byId, seed: () => seeded.publicPages! },
]

/** Walk every page of a route. Returns the ids in order, the cursors it was handed, and the page count. */
async function walk(w: Walkable) {
  const ids: string[] = []
  const cursors: string[] = []
  let cursor: string | null = null
  let pages = 0
  do {
    const res = await get(A, withCursor(w.url(), cursor))
    expect(res.statusCode, `${w.name} page ${pages + 1}: ${res.body}`).toBe(200)
    const body = res.json() as Record<string, unknown>
    expect(Array.isArray(body), `${w.name} answers an object, never a bare array`).toBe(false)
    expect(body).toHaveProperty('nextCursor')
    for (const item of body[w.key] as Record<string, unknown>[]) ids.push(w.idOf(item))
    cursor = (body.nextCursor as string | null) ?? null
    if (cursor) cursors.push(cursor)
    pages++
  } while (cursor && pages < 30)
  return { ids, cursors, pages }
}

describe('every list endpoint pages on limit + an opaque cursor', () => {
  for (const w of WALKABLE) {
    it(`${w.name} walks 2+ pages and returns every seeded row once`, async () => {
      const { ids, cursors, pages } = await walk(w)
      expect(pages, 'a limit of 2 over 5 rows must take more than one page').toBeGreaterThanOrEqual(2)
      expect(new Set(ids).size, 'no row repeats').toBe(ids.length)
      for (const id of w.seed()) expect(ids, `${w.name} reaches ${id}`).toContain(id)
      // opaque: no seeded id (nor a bare epoch|id pair) can be read out of any token
      for (const c of cursors) {
        const plain = Buffer.from(c, 'base64url').toString('latin1')
        for (const id of w.seed()) expect(plain.includes(id), `${w.name}: a cursor carries ${id}`).toBe(false)
        expect(plain, 'no plaintext separator survives').not.toMatch(/\d{9,}[|\0]/)
      }
    }, 120_000)

    it(`${w.name} answers a tampered cursor with a 400 invalid_cursor problem`, async () => {
      const { cursors } = await walk(w)
      const good = cursors[0]!
      const flipped = good.slice(0, 20) + (good[20] === 'A' ? 'B' : 'A') + good.slice(21)
      for (const bad of [flipped, `${good}xxxx`, 'not-a-cursor', good.slice(0, 10)]) {
        const res = await get(A, withCursor(w.url(), bad))
        expect(res.statusCode, `${w.name} ${bad}`).toBe(400)
        expect(res.headers['content-type']).toContain('application/problem+json')
        expect((res.json() as { code: string }).code).toBe('invalid_cursor')
      }
    }, 120_000)

    it(`${w.name} refuses a cursor from tenant A on tenant B`, async () => {
      const { cursors } = await walk(w)
      const res = await get(B, withCursor(w.url(), cursors[0]!))
      // Routes naming no resource reach the cursor check and answer 400. A route that names a resource
      // of tenant A (page, space) cannot even find it in B, so it answers its uniform 404 first. Either
      // way nothing is paged and no item is returned.
      expect([400, 404], `${w.name}: ${res.body}`).toContain(res.statusCode)
      expect(JSON.stringify(res.json())).not.toContain('nextCursor":"')
      for (const id of w.seed()) expect(res.body.includes(id), `${w.name} leaked ${id} to tenant B`).toBe(false)
    }, 120_000)
  }

  it('a cursor from one list is refused on another list of the same tenant', async () => {
    const { cursors } = await walk(WALKABLE.find((w) => w.name === 'GET /members')!)
    for (const url of ['/webhooks', '/members/invites', '/spaces', '/feed', '/notifications']) {
      const res = await get(A, withCursor(url, cursors[0]!))
      expect(res.statusCode, url).toBe(400)
    }
  }, 120_000)

  it('the old paging parameters are gone from the routes that had them', async () => {
    // `first` (spaces/:id/pages) is now `limit`, `before` (comments, feed, notifications, review queue)
    // is now `cursor`: sending the old name pages nothing and is not an error.
    const old = await get(A, `/pages/${pageId}/comments?before=${encodeURIComponent('garbage')}`)
    expect(old.statusCode).toBe(200)
    const first = await get(A, `/spaces/${spaceId}/pages?limit=2`)
    expect(first.statusCode).toBe(200)
    expect((first.json() as { pages: unknown[] }).pages.length).toBeLessThanOrEqual(2)
  })
})

// Permission-store rosters only continue past a page size the routes cannot lower, so tamper and
// tenant binding are tested with a cursor sealed directly under the route's scope.
describe('permission-store rosters take the same sealed cursor', () => {
  const ROSTERS = () => [
    { name: 'GET /spaces/:id/access', url: `/spaces/${spaceId}/access`, scope: `space-access:${spaceId}` },
    { name: 'GET /pages/:id/access', url: `/pages/${pageId}/access`, scope: `page-access:${pageId}` },
    { name: 'GET /pages/:id/restrict', url: `/pages/${pageId}/restrict`, scope: `page-restrictions:${pageId}` },
    { name: 'GET /spaces/:id/groups', url: `/spaces/${spaceId}/groups`, scope: `space-groups:${spaceId}` },
  ]
  for (const idx of [0, 1, 2, 3]) {
    it(`roster ${idx} answers an unsealed or foreign cursor with a 400`, async () => {
      const r = ROSTERS()[idx]!
      expect((await get(A, r.url)).statusCode, `${r.name} without a cursor`).toBe(200)
      expect((await get(A, withCursor(r.url, 'plain-continuation-token'))).statusCode, r.name).toBe(400)
      const foreign = sealCursor('x', B.id, r.scope)
      const res = await get(A, withCursor(r.url, foreign))
      expect(res.statusCode, `${r.name}: a cursor sealed for tenant B`).toBe(400)
      expect((res.json() as { code: string }).code).toBe('invalid_cursor')
      const otherScope = sealCursor('x', A.id, 'some-other-list')
      expect((await get(A, withCursor(r.url, otherScope))).statusCode, `${r.name}: a cursor of another list`).toBe(400)
    })
  }
})

describe('the helper binds a cursor to workspace, endpoint and key', () => {
  it('round-trips, and fails closed on every mismatch', () => {
    const token = sealCursor('1700000000.123456|row-id', 'tenant_x', 'members')
    expect(openCursor(token, 'tenant_x', 'members')).toBe('1700000000.123456|row-id')
    expect(() => openCursor(token, 'tenant_y', 'members'), 'another workspace').toThrow(InvalidCursorError)
    expect(() => openCursor(token, 'tenant_x', 'webhooks'), 'another endpoint').toThrow(InvalidCursorError)
    // Change a middle character: the last base64url character may only carry padding bits.
    const mid = token.length >> 1
    const tampered = token.slice(0, mid) + (token[mid] === 'A' ? 'B' : 'A') + token.slice(mid + 1)
    expect(tampered).not.toBe(token)
    expect(() => openCursor(tampered, 'tenant_x', 'members'), 'tampered').toThrow(InvalidCursorError)
    expect(() => openCursor('', 'tenant_x', 'members')).not.toThrow() // empty = first page
    expect(openCursor(undefined, 'tenant_x', 'members')).toBeUndefined()
  })

  it('never reuses a nonce, so two tokens for one position differ', () => {
    expect(sealCursor('p', 't', 's')).not.toBe(sealCursor('p', 't', 's'))
  })
})

describe('/search pages in the body and keeps the headers as a deprecated duplicate', () => {
  it('answers { results, nextCursor } and marks the header form for removal', async () => {
    const res = await get(A, '/search?q=lcfam-page')
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { results: unknown[]; nextCursor: string | null }
    expect(Array.isArray(body.results)).toBe(true)
    expect(body).toHaveProperty('nextCursor')
    expect(res.headers.deprecation, 'RFC 9745 Deprecation').toMatch(/^@\d+$/)
    expect(res.headers.sunset, 'RFC 8594 Sunset').toMatch(/GMT$/)
    expect(res.headers['x-search-has-more']).toBeDefined()
    if (body.nextCursor) expect(res.headers['x-search-cursor']).toBe(body.nextCursor)
  })

  it('an empty query is an empty body, not a bare array', async () => {
    const res = await get(A, '/search?q=')
    expect(res.json()).toEqual({ results: [], nextCursor: null })
  })
})
