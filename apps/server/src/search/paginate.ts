import type { SearchHit } from '@wikistead/hooks'

// Two-stage search pages after the FGA confirmation.
//
// Meilisearch over-fetches candidates and OpenFGA confirms them. The page is cut from the confirmed set,
// so hidden hits do not shrink a page while visible ones exist past the cutoff.
//  - Only FGA-confirmed hits are returned.
//  - `hasMore` reports that more authorized results may exist.
//  - Relevance order is preserved.

export const SEARCH_PAGE_SIZE = 20
export const SEARCH_CANDIDATE_LIMIT = 60 // stage-1 over-fetch = PAGE_SIZE * 3
// Per-request scan budget, bounding search and FGA work however few hits the user may see. The cursor
// continues the scan in the next request.
export const SEARCH_MAX_SCAN = SEARCH_PAGE_SIZE * 10 // 200 candidates / request

export function paginateAuthorized(
  candidates: SearchHit[],
  authorized: Set<string>,
  pageSize: number = SEARCH_PAGE_SIZE,
  candidateLimit: number = SEARCH_CANDIDATE_LIMIT,
): { results: SearchHit[]; hasMore: boolean } {
  const authed = candidates.filter((h) => authorized.has(h.id)) // FGA-confirmed only
  const results = authed.slice(0, pageSize)
  const hasMore = authed.length > pageSize || candidates.length >= candidateLimit
  return { results, hasMore }
}

// Fills a page of authorized hits by scanning ranked candidate windows until `pageSize` hits, the end of
// the candidates, or `maxScan`. Returns `nextCursor` (the offset to resume at) when more may exist.
// Only `authorize`d ids are returned, in rank order.
export async function fillAuthorizedPage(
  fetchWindow: (offset: number, limit: number) => Promise<SearchHit[]>,
  authorize: (ids: string[]) => Promise<Set<string>>,
  opts: { startOffset?: number; pageSize?: number; windowSize?: number; maxScan?: number } = {},
): Promise<{ results: SearchHit[]; nextCursor: number | null }> {
  const pageSize = opts.pageSize ?? SEARCH_PAGE_SIZE
  const windowSize = opts.windowSize ?? SEARCH_CANDIDATE_LIMIT
  const maxScan = opts.maxScan ?? SEARCH_MAX_SCAN
  let offset = Math.max(0, opts.startOffset ?? 0)
  const results: SearchHit[] = []
  let scanned = 0

  while (results.length < pageSize && scanned < maxScan) {
    const window = await fetchWindow(offset, windowSize)
    if (window.length === 0) return { results, nextCursor: null } // candidate stream exhausted
    const authed = await authorize(window.map((h) => h.id))
    for (const h of window) if (authed.has(h.id) && results.length < pageSize) results.push(h)
    offset += window.length
    scanned += window.length
    if (window.length < windowSize) return { results, nextCursor: null } // short window = last page
  }
  // Full page or scan budget reached: more may exist.
  return { results, nextCursor: offset }
}
