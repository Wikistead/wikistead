import type { OpenFgaClient } from '@openfga/sdk'
import { filterAuthorized } from '@wikistead/authz'
import type { TenantDb } from './db/index.js'

// Broken and unlinked pages, from the link index of published pages, as seen by `subject`: a link to a
// deleted, private or never-existing page counts the same, and links from hidden pages are ignored.
// `pageIds` must already be checked as visible to `subject`.

interface Args { subject: string; pageIds: string[] }

/** For each page with links to pages the caller cannot open: how many such pages it links to. */
export async function countBrokenLinks(db: TenantDb, fga: OpenFgaClient, args: Args): Promise<Map<string, number>> {
  const edges = await db.sql<{ from: string; to: string }[]>`
    SELECT DISTINCT from_page_id AS from, to_page_id AS to FROM page_links WHERE from_page_id = ANY(${args.pageIds})`
  const opens = await filterAuthorized(fga, args.subject, 'view', [...new Set(edges.map((e) => e.to))])
  const counts = new Map<string, number>()
  for (const e of edges) if (!opens.has(e.to)) counts.set(e.from, (counts.get(e.from) ?? 0) + 1)
  return counts
}

const SOURCES_PER_ROUND = 10

/** The pages that no page the caller can open links to. */
export async function findUnlinkedPages(db: TenantDb, fga: OpenFgaClient, args: Args): Promise<Set<string>> {
  const edges = await db.sql<{ from: string; to: string }[]>`
    SELECT DISTINCT from_page_id AS from, to_page_id AS to FROM page_links WHERE to_page_id = ANY(${args.pageIds}) ORDER BY 1, 2`
  const sources = new Map(args.pageIds.map((id) => [id, [] as string[]]))
  for (const e of edges) sources.get(e.to)!.push(e.from)
  const unlinked = new Set(args.pageIds)
  // One visible source settles a page, so a much-linked page need not have all of its sources checked.
  for (let at = 0; ; at += SOURCES_PER_ROUND) {
    const round = [...unlinked].map((id) => [id, sources.get(id)!.slice(at, at + SOURCES_PER_ROUND)] as const).filter(([, from]) => from.length)
    if (!round.length) return unlinked
    const opens = await filterAuthorized(fga, args.subject, 'view', [...new Set(round.flatMap(([, from]) => from))])
    for (const [id, from] of round) if (from.some((s) => opens.has(s))) unlinked.delete(id)
  }
}
