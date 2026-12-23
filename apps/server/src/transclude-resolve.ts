import type { OpenFgaClient } from '@openfga/sdk'
import type { CheckContext } from '@wikistead/authz'
import { sliceSectionBySlug, sliceBlockByAnchor } from '@wikistead/macro-render'
import { canViewPage } from './page-view-gate.js'
import type { TenantDb } from './db/index.js'

// Resolves one page-transclude reference. Viewing host page A is not enough: the viewer needs `view` on
// the transcluded page B, otherwise they get a placeholder that is identical whether B is hidden,
// unpublished or missing. Cycles and depth are guarded.

export const MAX_TRANSCLUDE_DEPTH = 5

// Whether to stop before visiting `next`: a cycle or too deep. Either renders the placeholder.
export function transcludeStop(chain: readonly string[], next: string): 'cycle' | 'depth' | null {
  if (chain.includes(next)) return 'cycle'
  if (chain.length >= MAX_TRANSCLUDE_DEPTH) return 'depth'
  return null
}

export type TranscludeResult =
  | { ok: true; content: string }
  | { ok: false; reason: 'cycle' | 'depth' | 'denied' } // 'denied' hides whether the page exists

export async function resolveTranscludeRef(
  deps: { db: TenantDb; fga: OpenFgaClient },
  args: { principal: string; refPageId: string; chain?: readonly string[]; context?: CheckContext },
): Promise<TranscludeResult> {
  // Split at the first `#` before any check, so the cycle check and FGA object use the bare page id.
  // Visibility is per page, so fragments need no check of their own.
  const hashIdx = args.refPageId.indexOf('#')
  const refPageId = hashIdx === -1 ? args.refPageId : args.refPageId.slice(0, hashIdx)
  const fragment = hashIdx === -1 ? null : args.refPageId.slice(hashIdx + 1)

  const chain = args.chain ?? []
  const stop = transcludeStop(chain, refPageId)
  if (stop) return { ok: false, reason: stop }

  // Check view on the referenced page. A guest's context carries the time so an expired link denies.
  if (!(await canViewPage(deps.fga, args.principal, refPageId, args.context))) {
    return { ok: false, reason: 'denied' }
  }
  const [row] = await deps.db.sql<{ published_md: string | null }[]>`
    SELECT published_md FROM pages WHERE id = ${refPageId}`
  // Unpublished or missing: the same placeholder.
  if (!row?.published_md) return { ok: false, reason: 'denied' }
  if (!fragment) return { ok: true, content: row.published_md }

  // `#<slug>` is a section and `#^<id>` a block ref. An unknown one returns the same 'denied' placeholder.
  const sliced = fragment.startsWith('^')
    ? sliceBlockByAnchor(row.published_md, fragment.slice(1))
    : sliceSectionBySlug(row.published_md, fragment)
  if (sliced == null) return { ok: false, reason: 'denied' }
  return { ok: true, content: sliced }
}
