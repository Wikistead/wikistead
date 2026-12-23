// Related pages by meaning, for members, share-link guests and public readers.
//
// Stage 1 (Meilisearch `/similar`) searches only within pages this viewer could reach. Stage 2
// re-checks every candidate with OpenFGA just before returning. The response carries no score or
// count, so it cannot reveal how many hidden pages exist. The caller has already checked the current page.
import type { OpenFgaClient } from '@openfga/sdk'
import { filterAuthorized } from '@wikistead/authz'
import type { SearchDriver, SearchHit, SimilarScope } from '@wikistead/hooks'
import { withTenantTx } from '../db/index.js'

export const RELATED_DISPLAY = 8
export const RELATED_CANDIDATES = 100
const SUBTREE_CAP = 2000
const SUBTREE_DEPTH = 12

export type RelatedViewer =
  | { kind: 'member'; userId: string; groups: string[] }
  | { kind: 'guest'; shareLinkId: string; resource: { type: string; id: string } }
  | { kind: 'public' }

export interface RelatedPage { id: string; title: string; icon?: string }

// Only stage-1 candidates are cached, keyed first by viewer class and scope so lists never cross
// viewers. Stage 2 is never cached, so a revoked grant applies on the next request.
export function candidateCacheKey(viewer: RelatedViewer, tenantId: string, pageId: string, version: string): string {
  const head = viewer.kind === 'member' ? `member:${viewer.userId}`
    : viewer.kind === 'guest' ? `guest:${viewer.shareLinkId}`
    : `public:${tenantId}`
  return `${head}|${tenantId}|${pageId}|${version}`
}

export class CandidateCache {
  private readonly entries = new Map<string, { at: number; hits: SearchHit[] }>()
  constructor(private readonly ttlMs = 60_000, private readonly max = 2000) {}
  get(key: string): SearchHit[] | undefined {
    const e = this.entries.get(key)
    if (!e) return undefined
    if (Date.now() - e.at > this.ttlMs) { this.entries.delete(key); return undefined }
    return e.hits
  }
  set(key: string, hits: SearchHit[]): void {
    if (this.entries.size >= this.max) this.entries.delete(this.entries.keys().next().value!)
    this.entries.set(key, { at: Date.now(), hits })
  }
  clear(): void { this.entries.clear() }
}

export const relatedCandidateCache = new CandidateCache()

function subjectOf(viewer: RelatedViewer): { subject: string; context?: { current_time: string } } {
  if (viewer.kind === 'member') return { subject: `user:${viewer.userId}` }
  // Time-bounded links carry a non_expired condition: without the clock the check fails closed for every timed link.
  if (viewer.kind === 'guest') return { subject: `share_link:${viewer.shareLinkId}`, context: { current_time: new Date().toISOString() } }
  return { subject: 'user:anonymous' }
}

interface CurrentRow { space_id: string; content_hash: string | null }

// The link's page and its live descendants. Restricted descendants are included, and stage 2 decides access.
async function subtreeIds(tenantId: string, rootId: string): Promise<string[]> {
  return (await withTenantTx(tenantId, async (tx) => {
    const rows = await tx<{ id: string }[]>`
      WITH RECURSIVE sub(id, depth) AS (
        SELECT id, 0 FROM pages WHERE id = ${rootId} AND deleted_at IS NULL
        UNION ALL
        SELECT p.id, sub.depth + 1 FROM pages p JOIN sub ON p.parent_id = sub.id
        WHERE p.deleted_at IS NULL AND sub.depth < ${SUBTREE_DEPTH}
      )
      SELECT id FROM sub LIMIT ${SUBTREE_CAP}`
    return rows.map((r) => r.id)
  })) as string[]
}

export async function scopeFor(viewer: RelatedViewer, tenantId: string, currentSpaceId: string): Promise<SimilarScope | null> {
  if (viewer.kind === 'member') return { kind: 'member', userId: viewer.userId, groups: viewer.groups, tenantMember: true }
  if (viewer.kind === 'public') return { kind: 'public', spaceId: currentSpaceId }
  if (viewer.resource.type === 'space') return { kind: 'space', spaceId: viewer.resource.id }
  if (viewer.resource.type === 'page') return { kind: 'pages', pageIds: await subtreeIds(tenantId, viewer.resource.id) }
  return null // any other resource reaches no pages
}

export async function relatedByMeaning(
  deps: { driver: SearchDriver; fga: OpenFgaClient; cache?: CandidateCache },
  args: { tenantId: string; pageId: string; viewer: RelatedViewer },
): Promise<RelatedPage[]> {
  const { driver, fga } = deps
  const cache = deps.cache ?? relatedCandidateCache
  if (!driver.similar) return []
  const { tenantId, pageId, viewer } = args

  const current = (await withTenantTx(tenantId, async (tx) => {
    const [r] = await tx<CurrentRow[]>`
      SELECT p.space_id, e.content_hash
      FROM pages p LEFT JOIN page_embeddings e ON e.tenant_id = p.tenant_id AND e.page_id = p.id
      WHERE p.id = ${pageId} AND p.deleted_at IS NULL`
    return r ?? null
  })) as CurrentRow | null
  if (!current || !current.content_hash) return [] // no vector: nothing is near it

  const key = candidateCacheKey(viewer, tenantId, pageId, current.content_hash)
  let candidates = cache.get(key)
  if (!candidates) {
    const scope = await scopeFor(viewer, tenantId, current.space_id)
    if (!scope) return []
    candidates = await driver.similar({ tenantId, pageId, scope, limit: RELATED_CANDIDATES })
    cache.set(key, candidates)
  }

  // Exclude the page itself, pages it already links to, and other tenants' pages.
  const linked = (await withTenantTx(tenantId, async (tx) =>
    (await tx<{ to_page_id: string }[]>`SELECT DISTINCT to_page_id FROM page_links WHERE from_page_id = ${pageId}`).map((r) => r.to_page_id),
  )) as string[]
  const skip = new Set([pageId, ...linked])
  const ids = candidates.filter((h) => h.tenantId === tenantId && !skip.has(h.id)).map((h) => h.id)
  if (ids.length === 0) return []

  // Stage 2: the authoritative check as this viewer.
  const { subject, context } = subjectOf(viewer)
  const allowed = await filterAuthorized(fga, subject, 'view', ids, context)

  // Titles come from Postgres. The index is never trusted for them. Unpublished pages are dropped for every viewer, since a
  // stale index or an existing grant could otherwise surface a draft.
  const authorized = ids.filter((id) => allowed.has(id))
  if (authorized.length === 0) return []
  const rows = (await withTenantTx(tenantId, async (tx) => tx<{ id: string; title: string; published_at: Date | null }[]>`
    SELECT id, title, published_at FROM pages WHERE id = ANY(${authorized}) AND deleted_at IS NULL`)) as { id: string; title: string; published_at: Date | null }[]
  const byId = new Map(rows.filter((r) => r.published_at !== null).map((r) => [r.id, r]))
  const iconOf = new Map(candidates.map((h) => [h.id, h.icon]))
  const out: RelatedPage[] = []
  for (const id of authorized) {
    const r = byId.get(id)
    if (!r) continue
    const icon = iconOf.get(id)
    out.push({ id, title: r.title, ...(icon ? { icon } : {}) })
    if (out.length >= RELATED_DISPLAY) break
  }
  return out
}
