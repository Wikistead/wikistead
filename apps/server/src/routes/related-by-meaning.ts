// "Related by meaning" routes: related pages (members, share-link guests, public readers),
// plus topics and graph similarity edges (members only).
//
// Every response is `Cache-Control: private, no-store` because its content depends on the viewer.
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { OpenFgaClient } from '@openfga/sdk'
import { check, checkRelation, filterAuthorized, fgaClient } from '@wikistead/authz'
import { withTenantTx } from '../db/index.js'
import { relatedByMeaning, type RelatedViewer } from '../embeddings/related.js'
import { computeTopics, similarityEdges, topicsCacheKey, TOPICS_MAX_PAGES, type Topic } from '../embeddings/topics.js'
import { decodeVector } from '../embeddings/passage.js'
import { getEmbedder } from '../embeddings/embedder.js'
import { getLocalGraph, principalForPage, type GraphDepth } from './pages.js'
import { resolveTenantForRequest, tenantPublicEnabled, loadPublicPage } from './public.js'
import { problem, problemFromLegacy, tooManyRequests } from '../problem.js'
import { bumpRateBucket, API_RATE_LIMIT_WINDOW_S } from '../rate-limit.js'

const NO_STORE = 'private, no-store'
const notFound = (reply: FastifyReply) => problem(reply.header('Cache-Control', NO_STORE), 404, 'not_found', 'not found')

// Topics are expensive (k-means over up to 5,000 vectors), so they are cached briefly under a key
// derived from the exact set of visible pages.
const TOPICS_TTL_MS = 5 * 60_000
const topicsCache = new Map<string, { at: number; topics: Topic[] }>()
export function clearTopicsCacheForTests(): void { topicsCache.clear() }

// The two routes reachable without an account (share-link guests, anonymous public readers) each
// cost a Meilisearch query plus an OpenFGA batch check, so they are rate-limited per client IP.
// Members are not limited here. Read per request, and a non-positive or non-finite value disables it.
function similarRateMax(): number {
  const raw = process.env.SIMILAR_RL_IP_MAX
  if (raw == null || raw.trim() === '') return 60
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : Infinity
}

/**
 * Bump the per-IP bucket for one anonymous class. Sends the 429/503 itself and returns false when the
 * request must stop. Runs before any lookup, so the limit reveals nothing about whether the page exists.
 * A Valkey failure fails closed (503), like the other limiters.
 */
async function similarRateAllowed(app: FastifyInstance, reply: FastifyReply, cls: 'guest' | 'public', ip: string): Promise<boolean> {
  let ok: boolean
  try {
    ok = await bumpRateBucket(app.valkey, `rl:similar:${cls}:ip:${ip}`, similarRateMax(), API_RATE_LIMIT_WINDOW_S)
  } catch {
    problemFromLegacy(reply.header('Cache-Control', NO_STORE), 503, 'temporarily unavailable')
    return false
  }
  if (!ok) {
    tooManyRequests(reply.header('Cache-Control', NO_STORE), { code: 'rate_limited', retryAfterS: API_RATE_LIMIT_WINDOW_S, detail: 'too many requests' })
    return false
  }
  return true
}

// The topics of one space as `subject` sees them. The caller has checked that the subject can view the space.
export async function spaceTopicsFor(
  fga: OpenFgaClient, args: { tenantId: string; spaceId: string; subject: string },
): Promise<{ topics: Topic[]; tooLarge: boolean }> {
  const subject = args.subject
  if (!getEmbedder()) return { topics: [], tooLarge: false }
  const rows = (await withTenantTx(args.tenantId, async (tx) => tx<{ id: string; title: string; content_hash: string; vector: Uint8Array }[]>`
    SELECT p.id, p.title, e.content_hash, e.vector
    FROM pages p JOIN page_embeddings e ON e.tenant_id = p.tenant_id AND e.page_id = p.id
    WHERE p.space_id = ${args.spaceId} AND p.deleted_at IS NULL AND p.published_at IS NOT NULL
    ORDER BY p.id
    LIMIT ${TOPICS_MAX_PAGES + 1}`)) as { id: string; title: string; content_hash: string; vector: Uint8Array }[]
  if (rows.length > TOPICS_MAX_PAGES) return { topics: [], tooLarge: true }
  // Only pages this viewer can view take part, both in the grouping and in the names.
  const allowed = await filterAuthorized(fga, subject, 'view', rows.map((r) => r.id))
  const visible = rows.filter((r) => allowed.has(r.id))
  const key = topicsCacheKey(args.tenantId, args.spaceId, visible.map((r) => ({ id: r.id, contentHash: r.content_hash })))
  const cached = topicsCache.get(key)
  if (cached && Date.now() - cached.at <= TOPICS_TTL_MS) return { topics: cached.topics, tooLarge: false }
  const topics = computeTopics(visible.map((r) => ({ id: r.id, title: r.title, vector: decodeVector(r.vector) })))
  if (topicsCache.size >= 500) topicsCache.delete(topicsCache.keys().next().value!)
  topicsCache.set(key, { at: Date.now(), topics })
  return { topics, tooLarge: false }
}

export async function relatedByMeaningPlugin(app: FastifyInstance) {
  // Related pages for a member or a share-link guest (limited to what the link reaches). The caller
  // must be able to view the current page. Otherwise it is the same 404 as a missing page.
  app.get<{ Params: { pageId: string } }>('/pages/:pageId/similar', { config: { guest: 'view' } }, async (req, reply) => {
    if (req.guest && !(await similarRateAllowed(app, reply, 'guest', req.ip))) return reply
    const { subject, context } = principalForPage(req, req.params.pageId)
    if (!(await check(app.fga, subject, 'view', { type: 'page', id: req.params.pageId }, context))) return notFound(reply)
    const viewer: RelatedViewer = req.guest
      ? { kind: 'guest', shareLinkId: req.guest.shareLinkId, resource: req.guest.resource }
      : { kind: 'member', userId: req.user.sub, groups: req.user.groups }
    const pages = await relatedByMeaning({ driver: app.searchDriver, fga: app.fga }, { tenantId: req.tenant.id, pageId: req.params.pageId, viewer })
    reply.header('Cache-Control', NO_STORE)
    return { pages }
  })

  // Related pages for an anonymous reader of a web-published page: the same gates as GET /public/pages/:pageId (the
  // tenant's public switch, `view` for user:anonymous, published), then only the space's public pages as candidates.
  app.get<{ Params: { pageId: string } }>('/public/pages/:pageId/related', async (req, reply) => {
    if (!(await similarRateAllowed(app, reply, 'public', req.ip))) return reply
    const tenant = await resolveTenantForRequest(req.headers.host ?? '')
    if (!tenant) return notFound(reply)
    if (!(await tenantPublicEnabled(tenant.id))) return notFound(reply)
    if (!(await checkRelation(fgaClient, 'user:anonymous', 'view', { type: 'page', id: req.params.pageId }))) return notFound(reply)
    if (!(await loadPublicPage(tenant.id, req.params.pageId))) return notFound(reply)
    const pages = await relatedByMeaning({ driver: app.searchDriver, fga: app.fga }, { tenantId: tenant.id, pageId: req.params.pageId, viewer: { kind: 'public' } })
    reply.header('Cache-Control', NO_STORE)
    return { pages }
  })

  // Members only: a topic name summarizes many pages, which is not safe to expose to a guest scope.
  app.get<{ Params: { spaceId: string } }>('/spaces/:spaceId/topics', async (req, reply) => {
    reply.header('Cache-Control', NO_STORE)
    const subject = `user:${req.user.sub}`
    if (!(await check(app.fga, subject, 'view', { type: 'space', id: req.params.spaceId }))) return notFound(reply)
    return spaceTopicsFor(app.fga, { tenantId: req.tenant.id, spaceId: req.params.spaceId, subject })
  })

  // Similarity edges for the local graph. Members only, like the graph. Edges only join nodes that
  // getLocalGraph has already filtered by view, so they never name a page the viewer cannot see.
  app.get<{ Params: { pageId: string }; Querystring: { depth?: string } }>('/pages/:pageId/graph/similar', async (req, reply) => {
    reply.header('Cache-Control', NO_STORE)
    const { subject, context } = principalForPage(req, req.params.pageId)
    const parsed = Number.parseInt(req.query.depth ?? '1', 10)
    const depth = (Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 3) : 1) as GraphDepth
    const graph = await getLocalGraph(req.db, app.fga, { pageId: req.params.pageId, depth, subject, context })
    if (!getEmbedder()) return { edges: [] }
    const ids = graph.nodes.map((n) => n.id)
    const rows = (await withTenantTx(req.tenant.id, async (tx) => tx<{ page_id: string; vector: Uint8Array }[]>`
      SELECT page_id, vector FROM page_embeddings WHERE page_id = ANY(${ids})`)) as { page_id: string; vector: Uint8Array }[]
    return { edges: similarityEdges(rows.map((r) => ({ id: r.page_id, vector: decodeVector(r.vector) }))) }
  })
}
