// Permission boundaries of "related by meaning" on real Postgres, OpenFGA and Meilisearch, with a
// deterministic stub embedder. Every page shares one body, so only scoping and permission checks
// decide the results. Most cases also run with stage 1 widened to every page, leaving stage 2 alone.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { Index } from 'meilisearch'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples, writeTuples, deleteTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import type { SearchDriver, SearchHit } from '@wikistead/hooks'
import { createSpace, setSpacePublic } from '../routes/spaces.js'
import { createPage, publishPage, setPagePublic, setPagePrivate, restrictPageAccess, trashPage } from '../routes/pages.js'
import { revokeShareLink } from '../routes/share-links.js'
import { spaceTopicsFor, clearTopicsCacheForTests } from '../routes/related-by-meaning.js'
import { relatedByMeaning, relatedCandidateCache, CandidateCache, type RelatedViewer } from '../embeddings/related.js'
import { setEmbedderForTests, EmbedderUnavailableError, type Embedder, type EmbedKind } from '../embeddings/embedder.js'
import { clearQueryCacheForTests } from '../embeddings/query.js'
import { drainOutbox } from '../search/index.js'
import { buildApp } from '../app.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import type { Tenant } from '@wikistead/types'

// The per-IP cap has its own file, so it is off here.
process.env.SIMILAR_RL_IP_MAX = 'off'

// ── the stub embedder ────────────────────────────────────────────────────────────────────────────
const DIMS = 384
function hashVec(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0)
  for (const w of text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
    let h = 2166136261
    for (const ch of w) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619)
    v[(h >>> 0) % DIMS]! += 1
  }
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1
  return v.map((x) => x / n)
}
class StubEmbedder implements Embedder {
  readonly model = 'stub-hash-e5'
  readonly dimensions = DIMS
  calls = 0
  down = false
  async embed(texts: string[], _kind: EmbedKind): Promise<number[][]> {
    if (this.down) throw new EmbedderUnavailableError('stub is down')
    this.calls += texts.length
    return texts.map(hashVec)
  }
}
const stub = new StubEmbedder()

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 3600 }
const dev = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }
const TAG = `rmeaning${Date.now().toString(36)}`
const BODY = 'Orchard irrigation schedule for the apple trees, the river pump, the drip lines and the summer pruning plan.'
const LIMITED = `trelmeaning-limited-${Date.now().toString(36)}`
const ydoc = (t: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, t); return d })()))

let app: FastifyInstance
let db: TenantDb
let other: PrivateTenant
let otherDb: TenantDb
let S: string, S2: string, OS: string
const mine: string[] = []
let outboxBefore: Set<string>

// P (page-link root, public) ─┬─ C1 (published)      ← in a page link's reach
//                             ├─ C2 (published, restricted for the page link L)
//                             └─ D  (draft child)
// N (sibling of P, members only) · PRIV (private) · TR (trashed) · DR (draft, carries a stray public grant)
// PUB (public) · SP (public at index time, grant removed afterwards: stale isPublic) · ZB… (hidden from LIMITED)
// S2 (a public space): O (public through the space) · O2 (private in the public space)
// X: another tenant's page with the same body, public there, and dev-user is an admin of that tenant too.
const pg: Record<string, string> = {}

async function makePage(space: string, name: string, opts: { parent?: string; publish?: boolean; title?: string; body?: string; inDb?: TenantDb; tenantId?: string } = {}): Promise<string> {
  const d = opts.inDb ?? db
  const p = await createPage(d, fgaClient, app.searchDriver, { tenantId: opts.tenantId ?? TENANT, spaceId: space, userId: 'dev-user', title: opts.title ?? `${TAG} ${name}`, parentId: opts.parent ?? null })
  mine.push(p.id)
  pg[name] = p.id
  await admin`UPDATE pages SET ydoc = ${ydoc(opts.body ?? BODY)}, has_unpublished_changes = true WHERE id = ${p.id}`
  if (opts.publish) await publishPage(d, fgaClient, app.searchDriver, app.storageDriver, { pageId: p.id, subject: 'user:dev-user', createdBy: 'user:dev-user' })
  return p.id
}
async function settle(ids: string[] = mine): Promise<void> {
  await new Promise((r) => setTimeout(r, 300)) // let the inline processOutboxAsync calls finish first
  for (const id of ids) await drainOutbox(app.searchDriver, { pageId: id })
}
async function mkLink(resource: { type: 'page' | 'space'; id: string }, expiresInSeconds: number | null = null): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/share-links', headers: dev, payload: { resource, capability: 'view', expiresInSeconds } })
  expect(r.statusCode, r.body).toBe(201)
  return (r.json() as { id: string }).id
}
let seq = 0
const tokenFor = (linkId: string, resource: { type: 'page' | 'space'; id: string }) =>
  mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: linkId, resource, capability: 'view', anonId: `anon:${(Date.now() + seq++).toString(16).slice(-12).padStart(12, '0')}` })

const similarAs = (pageId: string, authorization: string) =>
  app.inject({ method: 'GET', url: `/pages/${pageId}/similar`, headers: { host: 'dev.localhost', authorization } })
const publicRelated = (pageId: string) => app.inject({ method: 'GET', url: `/public/pages/${pageId}/related`, headers: { host: 'dev.localhost' } })
const idsOf = (body: string) => (JSON.parse(body) as { pages: { id: string }[] }).pages.map((p) => p.id)
const names = (ids: string[]) => ids.map((id) => Object.keys(pg).find((k) => pg[k] === id) ?? id)

// Stage 1 widened to every fixture page, including another tenant's page with a forged tenant id.
function widened(): SearchDriver {
  const hits: SearchHit[] = Object.entries(pg).map(([name, id]) => ({ id, tenantId: name === 'X' ? other.id : TENANT, spaceId: '', title: name }))
  hits.push({ id: pg.X!, tenantId: TENANT, spaceId: '', title: 'X forged' })
  return { ...app.searchDriver, similar: async () => hits } as SearchDriver
}
const widenedAs = async (pageId: string, viewer: RelatedViewer, tenantId = TENANT) =>
  names((await relatedByMeaning({ driver: widened(), fga: fgaClient, cache: new CandidateCache() }, { tenantId, pageId, viewer })).map((p) => p.id))

beforeAll(async () => {
  outboxBefore = new Set((await admin<{ id: string }[]>`SELECT id FROM search_outbox`).map((r) => r.id))
  setEmbedderForTests(stub) // before buildApp, so ensureIndex configures the `page` embedder
  app = await buildApp()
  await app.ready()
  await admin`INSERT INTO tenant_settings (tenant_id, public_enabled) VALUES (${TENANT}, TRUE) ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = TRUE`
  db = await acquireTenantDb(asTenant(TENANT))
  S = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `${TAG}-s` })).id
  S2 = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `${TAG}-s2` })).id

  const P = await makePage(S, 'P', { publish: true })
  await makePage(S, 'C1', { parent: P, publish: true })
  await makePage(S, 'C2', { parent: P, publish: true })
  await makePage(S, 'D', { parent: P })
  await makePage(S, 'N', { publish: true })
  await makePage(S, 'PRIV', { publish: true })
  await makePage(S, 'TR', { publish: true })
  await makePage(S, 'DR')
  await makePage(S, 'PUB', { publish: true })
  await makePage(S, 'SP', { publish: true })
  // Pages LIMITED never sees, titled with a unique word.
  for (const i of [1, 2, 3, 4]) await makePage(S, `ZB${i}`, { publish: true, title: `zebracorn ledger ${i}`, body: `Zebracorn ledger entry ${i}: unicorn stables, hay invoices and saddle repairs.` })
  await setPagePublic(db, fgaClient, app.searchDriver, { pageId: P, tenantId: TENANT, userId: 'dev-user' })
  await setPagePublic(db, fgaClient, app.searchDriver, { pageId: pg.PUB!, tenantId: TENANT, userId: 'dev-user' })
  await setPagePublic(db, fgaClient, app.searchDriver, { pageId: pg.SP!, tenantId: TENANT, userId: 'dev-user' })
  await setPagePrivate(db, fgaClient, app.searchDriver, { pageId: pg.PRIV!, tenantId: TENANT, userId: 'dev-user' })
  await trashPage(db, fgaClient, app.searchDriver, { pageId: pg.TR!, userId: 'dev-user' })
  // A draft with a public grant, so FGA says anonymous may view it.
  await writeTuples(fgaClient, [{ user: 'user:*', relation: 'view_base', object: `page:${pg.DR}` }])

  await makePage(S2, 'O', { publish: true })
  await makePage(S2, 'O2', { publish: true })
  await setSpacePublic(db, fgaClient, app.searchDriver, { spaceId: S2, tenantId: TENANT, userId: 'dev-user' })
  await setPagePrivate(db, fgaClient, app.searchDriver, { pageId: pg.O2!, tenantId: TENANT, userId: 'dev-user' })

  // Another tenant's identical page, published and public there.
  other = await privateTenant(admin, 'trelmeaning')
  await admin`INSERT INTO tenant_settings (tenant_id, public_enabled) VALUES (${other.id}, TRUE) ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = TRUE`
  otherDb = await acquireTenantDb(asTenant(other.id))
  OS = (await createSpace(otherDb, fgaClient, { tenantId: other.id, userId: 'dev-user', plan: 'business', name: `${TAG}-x` })).id
  await makePage(OS, 'X', { publish: true, inDb: otherDb, tenantId: other.id })
  await setPagePublic(otherDb, fgaClient, app.searchDriver, { pageId: pg.X!, tenantId: other.id, userId: 'dev-user' })

  // LIMITED sees P, C1 and N only.
  await writeTuples(fgaClient, ['P', 'C1', 'N'].map((n) => ({ user: `user:${LIMITED}`, relation: 'view_direct', object: `page:${pg[n]}` })))
  await settle()
  // SP stops being public after its last reindex, so the index still says isPublic.
  await deleteTuples(fgaClient, [{ user: 'user:*', relation: 'view_base', object: `page:${pg.SP}` }])
}, 180_000)

afterAll(async () => {
  for (const id of mine) { await app.searchDriver.deleteDoc(id).catch(() => {}); await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {}) }
  await deleteObjectTuples(fgaClient, `page:${pg.DR}`).catch(() => {})
  await admin`DELETE FROM search_outbox WHERE page_id = ANY(${mine})`.catch(() => {})
  // Drop the vector jobs that boot may have queued for this file's pages.
  const now = await admin<{ id: string }[]>`SELECT id FROM search_outbox`
  const added = now.map((r) => r.id).filter((id) => !outboxBefore.has(id))
  if (added.length) await admin`DELETE FROM search_outbox WHERE id = ANY(${added})`
  await admin`DELETE FROM page_embeddings WHERE page_id = ANY(${mine})`.catch(() => {})
  await admin`DELETE FROM pages WHERE space_id IN (${S}, ${S2})`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id IN (${S}, ${S2})`.catch(() => {})
  for (const s of [S, S2, OS]) await deleteObjectTuples(fgaClient, `space:${s}`).catch(() => {})
  await admin`UPDATE tenant_settings SET public_enabled = FALSE WHERE tenant_id = ${TENANT}`.catch(() => {})
  await otherDb?.release()
  await other?.dispose()
  setEmbedderForTests(undefined) // back to the environment (no embedder)
  await app.searchDriver.ensureIndex() // remove the `page` embedder from the index
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 120_000)

// ── members ──────────────────────────────────────────────────────────────────────────────────────
describe('members', () => {
  it('returns only near pages the member can view', async () => {
    const res = await similarAs(pg.P!, 'Bearer dev-token')
    expect(res.statusCode, res.body).toBe(200)
    expect(res.headers['cache-control']).toBe('private, no-store')
    const got = names(idsOf(res.body))
    expect(got.length).toBeGreaterThan(0)
    expect(got.length).toBeLessThanOrEqual(8)
    for (const never of ['P', 'D', 'TR', 'DR', 'X']) expect(got, never).not.toContain(never)
    const body = JSON.parse(res.body) as Record<string, unknown>
    expect(Object.keys(body), 'no score, no total, no "more" flag').toEqual(['pages'])
  })

  it('stage 2 removes every page a limited member cannot view', async () => {
    // LIMITED views P (and its published children), N, and public pages.
    const got = await widenedAs(pg.P!, { kind: 'member', userId: LIMITED, groups: [] })
    expect(got.sort()).toEqual(['C1', 'C2', 'N', 'O', 'PUB'])
    // Only the publish check removes DR, which has a public grant.
  })

  it('returns 404 for a page the member cannot view', async () => {
    const res = await similarAs(pg.TR!, 'Bearer dev-token')
    expect(res.statusCode).toBe(404)
  })
})

// ── the tenant filter reaches Meilisearch ────────────────────────────────────────────────────────
describe('the stage-1 filter carries the tenant term', () => {
  it('starts each class filter with this tenant', async () => {
    const spy = vi.spyOn(Index.prototype, 'searchSimilarDocuments')
    relatedCandidateCache.clear()
    try {
      const L = await mkLink({ type: 'page', id: pg.P! })
      const L2 = await mkLink({ type: 'space', id: S })
      await similarAs(pg.P!, 'Bearer dev-token')
      await similarAs(pg.P!, `Bearer ${await tokenFor(L, { type: 'page', id: pg.P! })}`)
      await similarAs(pg.P!, `Bearer ${await tokenFor(L2, { type: 'space', id: S })}`)
      await publicRelated(pg.P!)
      const filters = spy.mock.calls.map((c) => String((c[0] as { filter?: unknown }).filter))
      expect(filters.length).toBe(4)
      for (const f of filters) expect(f.startsWith(`tenantId = "${TENANT}" AND `), f).toBe(true)
    } finally { spy.mockRestore() }
  })

  it('member search is hybrid, or keyword-only if the embedder is down', async () => {
    const spy = vi.spyOn(Index.prototype, 'search')
    clearQueryCacheForTests()
    try {
      const res = await app.inject({ method: 'GET', url: `/search?q=${encodeURIComponent(`${TAG} PUB`)}`, headers: dev })
      expect(res.statusCode, res.body).toBe(200)
      const params = spy.mock.calls.at(-1)![1] as { filter: string; hybrid?: unknown; vector?: unknown }
      expect(params.hybrid).toEqual({ embedder: 'page', semanticRatio: 0.5 })
      expect(Array.isArray(params.vector)).toBe(true)
      expect(params.filter.startsWith(`tenantId = "${TENANT}" AND `)).toBe(true)
      expect((res.json() as { results: { id: string }[] }).results.map((r) => r.id)).toContain(pg.PUB)

      stub.down = true
      clearQueryCacheForTests()
      const res2 = await app.inject({ method: 'GET', url: `/search?q=${encodeURIComponent(`${TAG} PUB`)}`, headers: dev })
      expect(res2.statusCode).toBe(200)
      expect((spy.mock.calls.at(-1)![1] as { hybrid?: unknown }).hybrid, 'keyword-only').toBeUndefined()
      expect((res2.json() as { results: { id: string }[] }).results.map((r) => r.id)).toContain(pg.PUB)
    } finally { stub.down = false; spy.mockRestore() }
  })
})

// ── revocation without re-embedding ──────────────────────────────────────────────────────────────
describe('revoked grants take effect on the next call', () => {
  it('reuses the stored vector and hides a revoked page at once', async () => {
    const viewer: RelatedViewer = { kind: 'member', userId: LIMITED, groups: [] }
    const grant = { user: `user:${LIMITED}`, relation: 'view_direct', object: `page:${pg.ZB1}` }
    await writeTuples(fgaClient, [grant])
    const calls = stub.calls
    await admin`INSERT INTO search_outbox (tenant_id, page_id, operation) VALUES (${TENANT}, ${pg.ZB1}, 'upsert')`
    await drainOutbox(app.searchDriver, { pageId: pg.ZB1! })
    expect(stub.calls, 'no embedder call for a permission-only change').toBe(calls)
    const cache = new CandidateCache()
    const before = await relatedByMeaning({ driver: app.searchDriver, fga: fgaClient, cache }, { tenantId: TENANT, pageId: pg.P!, viewer })
    expect(names(before.map((p) => p.id))).toContain('ZB1')
    await deleteTuples(fgaClient, [grant])
    // Stage 2 is never cached, so the next call drops it even without a reindex.
    const after = await relatedByMeaning({ driver: app.searchDriver, fga: fgaClient, cache }, { tenantId: TENANT, pageId: pg.P!, viewer })
    expect(names(after.map((p) => p.id))).not.toContain('ZB1')
  })
})

// ── topics ───────────────────────────────────────────────────────────────────────────────────────
describe('topics are computed over the viewer’s pages only', () => {
  it('keeps words from unviewable pages out of topic names', async () => {
    clearTopicsCacheForTests()
    const full = await spaceTopicsFor(fgaClient, { tenantId: TENANT, spaceId: S, subject: 'user:dev-user' })
    expect(full.topics.flatMap((t) => t.terms), 'the admin sees the word').toContain('zebracorn')
    const limited = await spaceTopicsFor(fgaClient, { tenantId: TENANT, spaceId: S, subject: `user:${LIMITED}` })
    const words = limited.topics.flatMap((t) => [t.name, ...t.terms, ...t.pages.map((p) => p.title)]).join(' ').toLowerCase()
    expect(words).not.toContain('zebracorn')
    expect(names(limited.topics.flatMap((t) => t.pages.map((p) => p.id))).sort()).toEqual(['C1', 'C2', 'N', 'P', 'PUB'])
  })
})

// ── guests, out of scope ─────────────────────────────────────────────────────────────────────────
describe('guests only get pages their link reaches', () => {
  let L: string
  beforeAll(async () => {
    L = await mkLink({ type: 'page', id: pg.P! })
    await restrictPageAccess(db, fgaClient, app.searchDriver, { pageId: pg.C2!, tenantId: TENANT, userId: 'dev-user', principal: `share_link:${L}` })
  }, 30_000)

  it('page link returns only published, unrestricted pages under P', async () => {
    relatedCandidateCache.clear()
    const res = await similarAs(pg.P!, `Bearer ${await tokenFor(L, { type: 'page', id: pg.P! })}`)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(names(idsOf(res.body))).toEqual(['C1'])
  })

  it('stage 2 alone removes pages outside a page link\'s reach', async () => {
    expect(await widenedAs(pg.P!, { kind: 'guest', shareLinkId: L, resource: { type: 'page', id: pg.P! } })).toEqual(['C1'])
  })

  it('space link excludes private, trashed, draft and outside pages', async () => {
    const L2 = await mkLink({ type: 'space', id: S })
    const viewer: RelatedViewer = { kind: 'guest', shareLinkId: L2, resource: { type: 'space', id: S } }
    const got = await widenedAs(pg.P!, viewer)
    expect(got).toContain('N')
    for (const never of ['PRIV', 'TR', 'DR', 'D', 'O', 'O2', 'X', 'P']) expect(got, never).not.toContain(never)
    const res = await similarAs(pg.P!, `Bearer ${await tokenFor(L2, { type: 'space', id: S })}`)
    expect(res.statusCode).toBe(200)
    const real = names(idsOf(res.body))
    for (const never of ['PRIV', 'TR', 'DR', 'D', 'O', 'O2', 'X']) expect(real, never).not.toContain(never)
  })

  it('returns 404 for a page outside the link', async () => {
    const res = await similarAs(pg.N!, `Bearer ${await tokenFor(L, { type: 'page', id: pg.P! })}`)
    expect(res.statusCode).toBe(404)
  })
})

// ── guests, revoked or expired ───────────────────────────────────────────────────────────────────
describe('revoked or expired links get nothing', () => {
  it('returns no rows after revocation', async () => {
    const L = await mkLink({ type: 'page', id: pg.P! })
    const tok = await tokenFor(L, { type: 'page', id: pg.P! })
    expect(names(idsOf((await similarAs(pg.P!, `Bearer ${tok}`)).body)).sort()).toEqual(['C1', 'C2'])
    await revokeShareLink(db, fgaClient, { id: L, userId: 'dev-user', tenantId: TENANT })
    const res = await similarAs(pg.P!, `Bearer ${tok}`)
    expect([401, 404]).toContain(res.statusCode)
    expect(res.body).not.toContain(pg.C1!)
  })

  it('returns rows for a timed link only until it expires', async () => {
    const live = await mkLink({ type: 'page', id: pg.P! }, 3600)
    const liveRes = await similarAs(pg.P!, `Bearer ${await tokenFor(live, { type: 'page', id: pg.P! })}`)
    expect(liveRes.statusCode, 'current_time is passed, so a live timed link works').toBe(200)
    expect(names(idsOf(liveRes.body)).sort()).toEqual(['C1', 'C2'])

    const short = await mkLink({ type: 'page', id: pg.P! }, 2)
    const tok = await tokenFor(short, { type: 'page', id: pg.P! })
    await new Promise((r) => setTimeout(r, 3000))
    const res = await similarAs(pg.P!, `Bearer ${tok}`)
    expect([401, 404]).toContain(res.statusCode)
    expect(res.body).not.toContain(pg.C1!)
  })
})

// ── public readers ───────────────────────────────────────────────────────────────────────────────
describe('public readers get only published public pages', () => {
  it('returns only the public pages of the space', async () => {
    relatedCandidateCache.clear()
    const res = await publicRelated(pg.P!)
    expect(res.statusCode, res.body).toBe(200)
    const got = names(idsOf(res.body))
    expect(got).toContain('PUB')
    for (const never of ['N', 'PRIV', 'DR', 'SP', 'X', 'C1', 'TR']) expect(got, never).not.toContain(never)
  })

  it('stage 2 removes drafts, stale-public and members-only pages', async () => {
    const got = await widenedAs(pg.P!, { kind: 'public' })
    expect(got).toContain('PUB')
    // O is public through its space, so it may appear once the scope is widened.
    for (const never of ['DR', 'SP', 'N', 'PRIV', 'C1', 'C2', 'D', 'TR', 'O2', 'X', 'ZB1']) expect(got, never).not.toContain(never)
  })

  it('hides a private page in a public space', async () => {
    const got = await widenedAs(pg.O!, { kind: 'public' })
    expect(got).not.toContain('O2')
    const res = await publicRelated(pg.O!)
    expect(res.statusCode).toBe(200)
    expect(names(idsOf(res.body))).not.toContain('O2')
  })

  it('returns 404 for a non-public page or with the tenant switch off', async () => {
    expect((await publicRelated(pg.N!)).statusCode).toBe(404)
    expect((await publicRelated(pg.DR!)).statusCode, 'a draft with a public grant is still not public').toBe(404)
    await admin`UPDATE tenant_settings SET public_enabled = FALSE WHERE tenant_id = ${TENANT}`
    try {
      expect((await publicRelated(pg.P!)).statusCode).toBe(404)
    } finally {
      await admin`UPDATE tenant_settings SET public_enabled = TRUE WHERE tenant_id = ${TENANT}`
    }
  })
})

// ── cross-tenant ─────────────────────────────────────────────────────────────────────────────────
describe('another tenant’s identical page never appears', () => {
  it('not for members, guests or public readers, even if forged', async () => {
    const L = await mkLink({ type: 'space', id: S })
    for (const viewer of [
      { kind: 'member', userId: 'dev-user', groups: [] }, // dev-user is an admin of the other tenant
      { kind: 'guest', shareLinkId: L, resource: { type: 'space', id: S } },
      { kind: 'public' },
    ] as RelatedViewer[]) {
      expect(await widenedAs(pg.P!, viewer), viewer.kind).not.toContain('X')
    }
  })
  it('the other tenant never gets this tenant’s pages', async () => {
    const got = await widenedAs(pg.X!, { kind: 'public' }, other.id)
    expect(got).toEqual([])
    const res = await app.inject({ method: 'GET', url: `/public/pages/${pg.X}/related`, headers: { host: other.AUTH.host } })
    expect(res.statusCode).toBe(200)
    for (const id of idsOf(res.body)) expect(mine.filter((m) => m !== pg.X)).not.toContain(id)
  })
})

// ── cache isolation ──────────────────────────────────────────────────────────────────────────────
describe('candidate cache is keyed by viewer class and scope', () => {
  it('uses separate entries for member, guest links and public', async () => {
    relatedCandidateCache.clear()
    const keys: string[] = []
    const getSpy = vi.spyOn(relatedCandidateCache, 'get').mockImplementation(function (this: CandidateCache, key: string) {
      keys.push(key)
      return CandidateCache.prototype.get.call(this, key)
    })
    try {
      const La = await mkLink({ type: 'page', id: pg.P! })
      const Lb = await mkLink({ type: 'page', id: pg.P! })
      const member = await similarAs(pg.P!, 'Bearer dev-token')
      const guestA = await similarAs(pg.P!, `Bearer ${await tokenFor(La, { type: 'page', id: pg.P! })}`)
      await similarAs(pg.P!, `Bearer ${await tokenFor(Lb, { type: 'page', id: pg.P! })}`)
      await publicRelated(pg.P!)
      expect(keys.length).toBe(4)
      expect(new Set(keys).size).toBe(4)
      expect(keys[0]).toMatch(/^member:dev-user\|/)
      expect(keys[1]).toMatch(new RegExp(`^guest:${La}\\|`))
      expect(keys[2]).toMatch(new RegExp(`^guest:${Lb}\\|`))
      expect(keys[3]).toMatch(new RegExp(`^public:${TENANT}\\|`))
      // The member's wider list never reaches the guest. All pages are near ties, so only the presence
      // of out-of-reach pages in the member's list is fixed.
      const memberOutside = names(idsOf(member.body)).filter((n) => !['C1', 'C2'].includes(n))
      expect(memberOutside.length).toBeGreaterThan(0)
      expect(names(idsOf(guestA.body)).sort()).toEqual(['C1', 'C2'])
    } finally { getSpy.mockRestore() }
  })
})

// ── topics and similarity edges are members only ─────────────────────────────────────────────────
describe('topics and similarity edges refuse guests', () => {
  it('rejects a guest token on both routes', async () => {
    const L = await mkLink({ type: 'space', id: S })
    const auth = `Bearer ${await tokenFor(L, { type: 'space', id: S })}`
    for (const url of [`/spaces/${S}/topics`, `/pages/${pg.P}/graph/similar`]) {
      const res = await app.inject({ method: 'GET', url, headers: { host: 'dev.localhost', authorization: auth } })
      expect(res.statusCode, url).toBe(401)
    }
  })
  it('returns topics and similarity edges to a member', async () => {
    const t = await app.inject({ method: 'GET', url: `/spaces/${S}/topics`, headers: dev })
    expect(t.statusCode, t.body).toBe(200)
    expect((t.json() as { topics: unknown[] }).topics.length).toBeGreaterThan(0)
    const g = await app.inject({ method: 'GET', url: `/pages/${pg.P}/graph/similar?depth=1`, headers: dev })
    expect(g.statusCode, g.body).toBe(200)
    expect(Array.isArray((g.json() as { edges: unknown[] }).edges)).toBe(true)
  })
})

// ── the embedder being down never blocks publishing or text search ───────────────────────────────
describe('embedder down', () => {
  it('publish and search still work, and the vector is filled on retry', async () => {
    stub.down = true
    let E: string
    try {
      E = await makePage(S, 'E', { publish: true, title: `${TAG} embedderdown` })
      await settle([E])
      const res = await app.inject({ method: 'GET', url: `/search?q=${encodeURIComponent(`${TAG} embedderdown`)}`, headers: dev })
      expect((res.json() as { results: { id: string }[] }).results.map((r) => r.id)).toContain(E)
      expect((await admin`SELECT 1 FROM search_outbox WHERE page_id = ${E}`).length, 'the row stays for retry').toBeGreaterThan(0)
      expect((await admin`SELECT 1 FROM page_embeddings WHERE page_id = ${E}`).length).toBe(0)
    } finally { stub.down = false }
    await admin`UPDATE search_outbox SET claimed_at = NULL WHERE page_id = ${E!}`.catch(() => {})
    await drainOutbox(app.searchDriver, { pageId: E! })
    expect((await admin`SELECT 1 FROM search_outbox WHERE page_id = ${E!}`).length).toBe(0)
    expect((await admin`SELECT 1 FROM page_embeddings WHERE page_id = ${E!}`).length).toBe(1)
  })
})
