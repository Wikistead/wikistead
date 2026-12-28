// SearchDriver and SearchHit are the published extension point defined in
// @wikistead/hooks. LogicalSearchDriver is the built-in implementation; registerSearchDriver()
// swaps in another.
import { MeiliSearch, MeiliSearchApiError, MeiliSearchRequestError, MeiliSearchTimeOutError } from 'meilisearch'
import type { SearchDoc } from '@wikistead/types'
import { SearchUnavailableError, type SearchDriver, type SearchHit, type SimilarScope } from '@wikistead/hooks'
import { groupFgaId } from '@wikistead/authz'
import { readerSnippet } from '@wikistead/macro-render'
import { SEARCH_CANDIDATE_LIMIT } from './paginate.js'
import { SpanKind } from '@opentelemetry/api'
import { withSpan } from '../telemetry/tracing.js'
import { getEmbedder } from '../embeddings/embedder.js'
import { PAGE_EMBEDDER } from '../embeddings/page-vector.js'

export type { SearchDriver, SearchHit, SimilarScope }

// Quotes a value for a Meilisearch filter. Every caller-supplied value goes through here: an unescaped
// `"` would close the quote and let the value inject clauses past the tenant term. Backslashes are
// escaped first so they cannot pair with the escapes added here.
export function meiliFilterValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

// The stage-1 filter string for one search. Exported for tests.
export function buildSearchFilter({ tenantId, userId, groups, spaceId, omitViewerFilter, tenantMember }: {
  tenantId: string; userId: string; groups: string[]; spaceId?: string; omitViewerFilter?: boolean; tenantMember?: boolean
}): string {
  const filters = [`tenantId = ${meiliFilterValue(tenantId)}`]
  if (!omitViewerFilter) {
    const visibilityFilter = [
      `viewerUsers = ${meiliFilterValue(`user:${userId}`)}`,
      // The index stores FGA group ids (`group:<hash>`), while `groups` holds IdP group names, so
      // convert with the shared groupFgaId.
      ...groups.map(g => `viewerGroups = ${meiliFilterValue(`group:${groupFgaId(tenantId, g)}`)}`),
      // Workspace-wide access, only for callers the route has confirmed are members.
      ...(tenantMember === true ? ['tenantWide = true'] : []),
      'isPublic = true',
    ].join(' OR ')
    filters.push(`(${visibilityFilter})`)
  }
  if (spaceId) filters.push(`spaceId = ${meiliFilterValue(spaceId)}`)
  return filters.join(' AND ')
}

// The stage-1 filter of a related-pages query, per viewer class. The tenant term is always ANDed first.
// Exported for tests.
export function buildSimilarFilter(tenantId: string, scope: SimilarScope): string {
  switch (scope.kind) {
    case 'member':
      return buildSearchFilter({ tenantId, userId: scope.userId, groups: scope.groups, tenantMember: scope.tenantMember })
    case 'pages':
      return `tenantId = ${meiliFilterValue(tenantId)} AND id IN [${scope.pageIds.map(meiliFilterValue).join(', ')}]`
    case 'space':
      return `tenantId = ${meiliFilterValue(tenantId)} AND spaceId = ${meiliFilterValue(scope.spaceId)}`
    case 'public':
      return `tenantId = ${meiliFilterValue(tenantId)} AND spaceId = ${meiliFilterValue(scope.spaceId)} AND isPublic = true`
  }
}

// A person waits for a read, so it gives up early. A write runs in the background.
const READ_TIMEOUT_MS = 5_000
const WRITE_TIMEOUT_MS = 30_000

const FILTERABLE_ATTRIBUTES = [
  'tenantId', 'viewerUsers', 'viewerGroups', 'isPublic', 'spaceId', 'tenantWide',
  'id', // a page-link guest's related candidates are an id list
]

// Maps "the engine cannot answer" to SearchUnavailableError: unreachable, timed out, 5xx, a refused key, or
// an index that does not exist yet. Any other refusal is a fault in our request and is thrown unchanged.
export function asSearchError(err: unknown): unknown {
  if (err instanceof MeiliSearchRequestError || err instanceof MeiliSearchTimeOutError) return new SearchUnavailableError(err)
  // A connection cut in the middle of an answer, or a gateway's HTML error page where JSON was expected.
  if (err instanceof TypeError || err instanceof SyntaxError) return new SearchUnavailableError(err)
  if (err instanceof MeiliSearchApiError) {
    const { status } = err.response
    const code = (err.cause as { code?: string } | undefined)?.code
    if (status >= 500 || status === 401 || status === 403 || code === 'index_not_found') return new SearchUnavailableError(err)
  }
  return err
}

// The index holds Markdown source, so the snippet is made here from the text a reader sees. It is made
// when first read: only the hits that pass the permission check are ever read, not the whole window.
function lazySnippet(hit: SearchHit, body: string, q: string, matches: { start: number; length: number }[]): void {
  let made: string | undefined
  Object.defineProperty(hit, 'snippet', {
    enumerable: true,
    get: () => {
      if (made !== undefined) return made
      // The query first, then the words the index matched (byte offsets into the source), which covers
      // typo tolerance and word segmentation.
      const bytes = Buffer.from(body)
      const matched = matches.map((m) => bytes.subarray(m.start, m.start + m.length).toString())
      made = readerSnippet(body, [q, ...q.split(/\s+/), ...matched])
      return made
    },
  })
}

// Logical isolation: all tenants share a single 'pages' index.
// TODO: NamespaceSearchDriver with a dedicated index or instance for namespace-isolated tenants.
export class LogicalSearchDriver implements SearchDriver {
  private readonly client: MeiliSearch // reads
  private readonly writer: MeiliSearch
  private readonly INDEX = 'pages'

  constructor() {
    const host = process.env.MEILI_HOST ?? 'http://localhost:7700'
    const apiKey = process.env.MEILI_MASTER_KEY
    this.writer = new MeiliSearch({ host, apiKey, timeout: WRITE_TIMEOUT_MS })
    this.client = new MeiliSearch({ host, apiKey, timeout: READ_TIMEOUT_MS })
  }

  // Reads the index settings, which goes through the key and the index and queues no task.
  async checkIndex(): Promise<boolean> {
    try {
      const index = this.client.index(this.INDEX)
      const have = new Set(await index.getFilterableAttributes())
      if (!FILTERABLE_ATTRIBUTES.every((a) => have.has(a))) return false
      // Adding the embedder can lose a race with another instance's write (see ensureEmbedder), so it is retried.
      return !getEmbedder() || (await index.getEmbedders())?.[PAGE_EMBEDDER] !== undefined
    } catch (err) {
      if ((err as { cause?: { code?: string } }).cause?.code === 'index_not_found') return false
      throw asSearchError(err)
    }
  }

  async ensureIndex(): Promise<void> {
    const index = this.writer.index(this.INDEX)
    const t1 = await index.updateFilterableAttributes(FILTERABLE_ATTRIBUTES)
    const t2 = await index.updateSearchableAttributes([
      // Order is ranking priority: title outranks body.
      'title',
      'body',
    ])
    // Fix the segmenters for title and body to CJK plus English. Per-document language detection is
    // unreliable for short or mixed-script text. Requires Meilisearch 1.10+.
    const t3 = await index.updateLocalizedAttributes([
      { attributePatterns: ['title', 'body'], locales: ['jpn', 'cmn', 'kor', 'eng'] },
    ])
    const tasks = [t1.taskUid, t2.taskUid, t3.taskUid]
    // Vectors are computed here and written into each document (`userProvided`). Configured only when an
    // embedder is (see ensureEmbedder).
    await this.writer.waitForTasks(tasks)
    await this.ensureEmbedder()
  }

  // Meilisearch (v1.13) constraints:
  //  - with a `userProvided` embedder, every written document needs `_vectors.page` (array or null) or the batch
  //    fails, so a leftover embedder is removed when this process has none
  //  - adding the embedder fails while any document lacks `_vectors.page`, so existing documents get a null vector
  //    first, then the embedder is added and every page is queued for reindex.
  private async ensureEmbedder(): Promise<void> {
    const index = this.writer.index(this.INDEX)
    const embedder = getEmbedder()
    const current = (await index.getEmbedders().catch(() => null))?.[PAGE_EMBEDDER] as { source?: string; dimensions?: number } | undefined
    if (!embedder) {
      if (current) await this.writer.waitForTask((await index.resetEmbedders()).taskUid)
      return
    }
    if (current?.source === 'userProvided' && current.dimensions === embedder.dimensions) return
    if (current) await this.writer.waitForTask((await index.resetEmbedders()).taskUid) // different length: reset
    let optedOut = 0
    for (let offset = 0; ; offset += 1000) {
      const page = await index.getDocuments<{ id: string }>({ fields: ['id'], limit: 1000, offset })
      if (page.results.length === 0) break
      const t = await index.updateDocuments(page.results.map((d) => ({ id: d.id, _vectors: { [PAGE_EMBEDDER]: null } })) as never)
      await this.writer.waitForTask(t.taskUid)
      optedOut += page.results.length
      if (page.results.length < 1000) break
    }
    const done = await this.writer.waitForTask((await index.updateEmbedders({ [PAGE_EMBEDDER]: { source: 'userProvided', dimensions: embedder.dimensions } })).taskUid)
    if (done.status === 'failed') {
      // Another instance wrote a document in between. Related pages and hybrid search are unavailable until
      // the next check (search/health.ts) adds it. Text search still works.
      console.warn(`[search] the page embedder could not be added to the index (${done.error?.code ?? 'unknown'}); retried at the next check`)
      return
    }
    if (optedOut > 0) {
      const { enqueueFullReindex } = await import('./reindex-all.js')
      const n = await enqueueFullReindex()
      console.log(`[search] page embedder added; ${n} page(s) queued to receive their vectors`)
    }
  }

  async similar({ tenantId, pageId, scope, limit }: { tenantId: string; pageId: string; scope: SimilarScope; limit: number }): Promise<SearchHit[]> {
    if (!getEmbedder()) return []
    if (scope.kind === 'pages' && scope.pageIds.length === 0) return []
    const filter = buildSimilarFilter(tenantId, scope)
    let hits: { id: string; tenantId: string; spaceId: string; title: string; icon?: string | null }[]
    try {
      const result = await withSpan('search.similar', { 'search.limit': limit }, () =>
        this.client.index(this.INDEX).searchSimilarDocuments<SearchDoc>({
          id: pageId, embedder: PAGE_EMBEDDER, filter, limit, attributesToRetrieve: ['id', 'tenantId', 'spaceId', 'title', 'icon'],
        }), SpanKind.CLIENT)
      hits = result.hits
    } catch (err) {
      // No document or no vector yet: no neighbours. Meilisearch answers `not_found_similar_id` for an
      // unknown id and [] for a null vector.
      const code = (err as { cause?: { code?: string } }).cause?.code
      if (code === 'not_found_similar_id') return []
      // No page embedder on the index: return no neighbours and no error.
      if (code === 'invalid_similar_embedder') return []
      throw asSearchError(err)
    }
    // Defense in depth, as in search(): drop hits from any other tenant.
    return hits.filter((h) => h.tenantId === tenantId && h.id !== pageId)
      .map((h) => ({ id: h.id, tenantId: h.tenantId, spaceId: h.spaceId, title: h.title, ...(typeof h.icon === 'string' && h.icon ? { icon: h.icon } : {}) }))
  }

  async search({ tenantId, userId, groups, q, spaceId, offset, limit, omitViewerFilter, tenantMember, vector }: {
    tenantId: string; userId: string; groups: string[]; q: string; spaceId?: string; offset?: number; limit?: number; omitViewerFilter?: boolean; tenantMember?: boolean; vector?: number[]
  }): Promise<SearchHit[]> {
    // TODO: route to NamespaceSearchDriver
    // Guest scans omit viewer terms (share links are not denormalized) and rely on tenant + space, with
    // the stage-2 FGA check as the real gate. The route must always pass a spaceId for guests.
    const filter = buildSearchFilter({ tenantId, userId, groups, spaceId, omitViewerFilter, tenantMember })

    // The span records only the limit, never the query or filter (user content and identity).
    const run = (vec: number[] | undefined) => withSpan('search.query', { 'search.limit': limit ?? SEARCH_CANDIDATE_LIMIT }, () =>
      this.client.index(this.INDEX).search<SearchDoc>(q, {
        filter,
        limit: limit ?? SEARCH_CANDIDATE_LIMIT, // over-fetch candidates for stage-2 FGA paging
        offset: offset ?? 0,                    // deep pagination resumes a ranked scan
        attributesToRetrieve: ['id', 'tenantId', 'spaceId', 'title', 'icon', 'body'],
        showMatchesPosition: true,
        // Hybrid only when the route embedded the query. The filter is the same either way.
        ...(vec ? { vector: vec, hybrid: { embedder: PAGE_EMBEDDER, semanticRatio: 0.5 } } : {}),
      }), SpanKind.CLIENT)
    // If the index refuses a hybrid query (no embedder yet), fall back to keyword-only. An engine that does not
    // answer is not asked again.
    const result = await run(vector)
      .catch((err: unknown) => {
        if (vector && err instanceof MeiliSearchApiError) return run(undefined)
        throw err
      })
      .catch((err: unknown) => { throw asSearchError(err) })
    // Defense in depth: stage 2 (FGA `view`) does not check tenancy, and another tenant's public page
    // would pass it. Drop any cross-tenant hit. The shorter window fails closed in the paging loop.
    return result.hits.filter((h) => h.tenantId === tenantId).map((h) => {
      const hit: SearchHit = { id: h.id, tenantId: h.tenantId, spaceId: h.spaceId, title: h.title }
      if (h.body) lazySnippet(hit, h.body, q, h._matchesPosition?.body ?? [])
      if (typeof h.icon === 'string' && h.icon) hit.icon = h.icon
      return hit
    })
  }

  async upsertDoc(doc: SearchDoc): Promise<void> {
    // One span per index round-trip, including the task wait. No document id.
    await withSpan('search.upsert_doc', {}, async () => {
      // primaryKey must be explicit: Meilisearch auto-detection fails when multiple
      // fields end with 'id' (e.g. 'id' and 'tenantId').
      const task = await this.writer.index(this.INDEX).addDocuments([doc], { primaryKey: 'id' })
      // waitForTask resolves with a failed task without throwing. Treat it as a failure so the outbox
      // row is retried.
      const done = await this.writer.waitForTask(task.taskUid)
      if (done.status === 'failed') throw new Error(`search index rejected the document: ${done.error?.code ?? 'unknown'}`)
    }, SpanKind.CLIENT).catch((err: unknown) => { throw asSearchError(err) })
  }

  async deleteDoc(pageId: string): Promise<void> {
    await withSpan('search.delete_doc', {}, async () => {
      const task = await this.writer.index(this.INDEX).deleteDocument(pageId)
      await this.writer.waitForTask(task.taskUid)
    }, SpanKind.CLIENT).catch((err: unknown) => { throw asSearchError(err) })
  }
}
