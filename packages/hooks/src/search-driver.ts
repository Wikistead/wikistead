// Extension point for search. The server falls back to LogicalSearchDriver when nothing is
// registered.
import type { SearchDoc } from '@wikistead/types'

export interface SearchHit {
  id: string
  tenantId: string
  spaceId: string
  title: string
  // Emoji icon from the published frontmatter, if any.
  icon?: string | null
  // Plain-text excerpt around the match (no markup, so the UI renders it as text). Only set on
  // hits that pass the FGA check.
  snippet?: string
}

// Candidate scope for related pages, per viewer class. Always combined with the tenant filter.
export type SimilarScope =
  // a member: the same viewer terms as their search
  | { kind: 'member'; userId: string; groups: string[]; tenantMember: boolean }
  // a page-link guest: the linked page's subtree
  | { kind: 'pages'; pageIds: string[] }
  // a space-link guest: the link's space, no viewer terms (the index carries no share links)
  | { kind: 'space'; spaceId: string }
  // a public reader: the current page's space, public documents only
  | { kind: 'public'; spaceId: string }

export interface SearchDriver {
  ensureIndex(): Promise<void>
  search(params: {
    tenantId: string
    userId: string
    groups: string[]
    q: string
    spaceId?: string
    // Candidate window. Defaults to the first window. The caller pages under a scan budget.
    offset?: number
    limit?: number
    // Share-link guest scan: the index has no share-link viewers, so only tenant and space filter
    // candidates. The caller must pass a space scope and run the FGA check on every hit.
    omitViewerFilter?: boolean
    // Set only when the caller is a tenant member, so workspace-wide documents are candidates.
    tenantMember?: boolean
    // Query embedding for hybrid search. Keyword-only when absent.
    vector?: number[]
  }): Promise<SearchHit[]>
  // Nearest pages by vector within `scope`. The caller re-checks every hit with OpenFGA.
  // Optional: drivers without vectors offer no related pages.
  similar?(params: { tenantId: string; pageId: string; scope: SimilarScope; limit: number }): Promise<SearchHit[]>
  upsertDoc(doc: SearchDoc): Promise<void>
  deleteDoc(pageId: string): Promise<void>
}

let _driver: SearchDriver | null = null

export function registerSearchDriver(driver: SearchDriver): void {
  _driver = driver
}

export function getSearchDriver(fallback: SearchDriver): SearchDriver {
  return _driver ?? fallback
}
