import type { OpenFgaClient } from '@openfga/sdk'
import { filterAuthorized } from '@wikistead/authz'
import type { SearchDriver } from '@wikistead/hooks'
import type { TenantDb } from '../db/index.js'

// FGA-scoped context for AI questions. Candidates come from search and then pass the same FGA `view`
// filter as /search (filterAuthorized), so the provider never sees a page the user cannot view, even if
// the index is stale. Only published content is used. This function makes no outbound calls. The
// provider call, consent and metering are in the route.

export const MAX_CONTEXT_PAGES = 8
export const MAX_CONTEXT_CHARS = 12_000

export interface GatheredContext {
  context: string
  sources: string[] // page ids that contributed, in rank order
}

export async function gatherAuthorizedContext(
  deps: { db: TenantDb; searchDriver: SearchDriver; fga: OpenFgaClient },
  args: { tenantId: string; userSub: string; groups: string[]; question: string },
): Promise<GatheredContext> {
  const hits = await deps.searchDriver.search({
    tenantId: args.tenantId, userId: args.userSub, groups: args.groups, q: args.question, offset: 0, limit: 20,
    tenantMember: true, // the assistant always runs for a signed-in member
  })
  if (hits.length === 0) return { context: '', sources: [] }

  const ids = hits.map((h) => h.id)
  // Authoritative stage-2 FGA check (identical to /search). Only view-authorized pages survive.
  const authorized = await filterAuthorized(deps.fga, `user:${args.userSub}`, 'view', ids)
  const orderedIds = ids.filter((id) => authorized.has(id)).slice(0, MAX_CONTEXT_PAGES)
  if (orderedIds.length === 0) return { context: '', sources: [] }

  const parts: string[] = []
  const sources: string[] = []
  let budget = MAX_CONTEXT_CHARS
  for (const id of orderedIds) {
    const [row] = await deps.db.sql<{ id: string; title: string; published_md: string | null }[]>`
      SELECT id, title, published_md FROM pages WHERE id = ${id}`
    if (!row?.published_md) continue // unpublished or empty: skipped
    const block = `# ${row.title}\n${row.published_md}`.slice(0, Math.max(budget, 0))
    if (!block) break
    parts.push(block)
    sources.push(id)
    budget -= block.length
    if (budget <= 0) break
  }
  return { context: parts.join('\n\n---\n\n'), sources }
}
