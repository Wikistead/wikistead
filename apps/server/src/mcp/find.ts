import { filterAuthorized } from '@wikistead/authz'
import type { SearchHit } from '@wikistead/hooks'
import { countBrokenLinks, findUnlinkedPages } from '../page-links.js'
import { InvalidCursorError, openCursor, sealNext } from '../pagination-cursor.js'
import { findPagesByTag, getRelatedPages, getSuggestedTags, keepTagged, listPagesFlat, type Page } from '../routes/pages.js'
import { listTemplates } from '../routes/templates.js'
import { fillAuthorizedPage, SEARCH_CANDIDATE_LIMIT, SEARCH_PAGE_SIZE } from '../search/paginate.js'
import { codeOf, refusal, statusOf, toolError, type McpTool } from './tool.js'

// Finding pages. Every result is something the caller can open.

const stateOf = (p: Page): string => (!p.published ? 'draft' : p.hasUnpublishedChanges ? 'unpublished changes' : 'published')

export const listPagesTool: McpTool = {
  name: 'list_pages',
  title: 'List pages in a space',
  description: "List the pages in a space that you can view, with their state. parentId: only the pages directly under that page. filter: 'unpublished' = drafts and changes you could publish; 'unlinked' = as far as you can see, no page links there; 'broken_links' = links to pages you cannot open.",
  scope: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      spaceId: { type: 'string', description: 'the space id' },
      parentId: { type: 'string' },
      filter: { type: 'string', enum: ['unpublished', 'unlinked', 'broken_links'] },
      cursor: { type: 'string', description: 'continue from a previous call (what this tool reported as `more after`)' },
    },
    required: ['spaceId'],
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const { spaceId, parentId } = args as { spaceId: string; parentId?: string }
    const filter = args.filter as 'unpublished' | 'unlinked' | 'broken_links' | undefined
    const subject = `user:${principal.sub}`
    // Reads the space flat with a bound and a cursor, and reports when there is more, so the model
    // does not treat the rest as missing. listPagesFlat returns 404 for a space the caller cannot open.
    const scope = `flat-pages:${spaceId}${parentId === undefined ? '' : `:${parentId}`}`
    let pages: Page[], nextCursor: string | null
    try {
      const cursor = args.cursor ? openCursor(args.cursor as string, req.tenant.id, scope) : undefined
      const listed = await listPagesFlat(req.db, app.fga, { spaceId, subject, ...(parentId === undefined ? {} : { parentId }), ...(cursor ? { cursor } : {}) })
      pages = listed.pages
      nextCursor = sealNext(listed.nextCursor, req.tenant.id, scope)
    } catch (e) {
      if (e instanceof InvalidCursorError) throw toolError('invalid cursor — call again without it')
      if (codeOf(e) === 'parent_not_found') throw toolError('parent page not found')
      if (statusOf(e) === 404) throw toolError('space not found')
      throw e
    }
    const ids = pages.map((p) => p.id)
    let broken = new Map<string, number>()
    if (filter === 'unpublished') {
      const mayEdit = await filterAuthorized(app.fga, subject, 'edit', ids)
      pages = pages.filter((p) => stateOf(p) !== 'published' && mayEdit.has(p.id))
    } else if (filter === 'unlinked') {
      const unlinked = await findUnlinkedPages(req.db, app.fga, { subject, pageIds: ids })
      pages = pages.filter((p) => unlinked.has(p.id))
    } else if (filter === 'broken_links') {
      broken = await countBrokenLinks(req.db, app.fga, { subject, pageIds: ids })
      pages = pages.filter((p) => broken.has(p.id))
    }
    if (!pages.length) return nextCursor ? `no visible pages on this page of results — more after ${nextCursor}` : 'no visible pages'
    // A parent the caller cannot open is omitted, since its id alone would reveal it exists.
    const parents = await filterAuthorized(app.fga, subject, 'view', [...new Set(pages.map((p) => p.parentId).filter((id): id is string => id !== null))])
    const body = pages.map((p) => {
      const links = broken.get(p.id)
      return `- ${p.title} (${p.id}) · ${stateOf(p)}`
        + (p.parentId !== null && parents.has(p.parentId) ? ` · in ${p.parentId}` : '')
        + (links === undefined ? '' : ` · ${links} ${links === 1 ? 'link' : 'links'} to pages you cannot open`)
    }).join('\n')
    return nextCursor ? `${body}\n(more after ${nextCursor} — call again with cursor)` : body
  },
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
/** The Markdown that links to a page. */
const linkTo = (p: { id: string; title: string }): string => `[${oneLine(p.title).replace(/[\\[\]]/g, '\\$&')}](/p/${p.id})`

export const searchTool: McpTool = {
  name: 'search',
  title: 'Search pages',
  description: 'Find pages you can view: full-text search with query, pages with a tag, or both. Returns the top matches with an excerpt, the space id and the Markdown link to the page.',
  scope: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'the search query' },
      tag: { type: 'string', description: 'only pages with this tag (see list_tags)' },
      spaceId: { type: 'string', description: 'only pages in this space' },
    },
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const q = (args.query as string | undefined)?.trim()
    const tag = (args.tag as string | undefined)?.trim()
    const spaceId = args.spaceId as string | undefined
    if (!q && !tag) throw toolError('query or tag is required')
    const subject = `user:${principal.sub}`
    let hits: Pick<SearchHit, 'id' | 'title' | 'spaceId' | 'snippet'>[]
    if (!q) hits = await findPagesByTag(req.db, app.fga, { tag: tag!, subject, spaceId, limit: SEARCH_PAGE_SIZE })
    else {
      // Same two-stage check as GET /search: the index filters by viewer set (needs the member's groups
      // from the token), then OpenFGA checks the candidates. One page of results.
      const found = await fillAuthorizedPage(
        (offset, limit) => app.searchDriver.search({ tenantId: principal.tenantId, userId: principal.sub, groups: principal.groups, q, spaceId, offset, limit, tenantMember: true }),
        async (ids) => filterAuthorized(app.fga, subject, 'view', tag ? await keepTagged(req.db, ids, tag) : ids),
        { startOffset: 0, windowSize: SEARCH_CANDIDATE_LIMIT },
      )
      hits = found.results
    }
    if (!hits.length) return 'no results'
    return hits.map((h) => `- ${h.title} (${h.id}) · space ${h.spaceId} · ${linkTo(h)}${h.snippet ? `\n  ${oneLine(h.snippet)}` : ''}`).join('\n')
  },
}

const SUGGESTIONS = 20

export const suggestLinksTool: McpTool = {
  name: 'suggest_links',
  title: 'Suggest pages to link to',
  description: 'Pages related to a page that it does not link to yet: they link to the same pages it links to. Reads published text only.',
  scope: 'read',
  inputSchema: { type: 'object', properties: { pageId: { type: 'string' } }, required: ['pageId'], additionalProperties: false },
  async run(req, app, principal, args) {
    const pageId = args.pageId as string
    const { groups } = await getRelatedPages(req.db, app.fga, { pageId, subject: `user:${principal.sub}` })
      .catch((e: unknown) => { throw refusal(e, 'page not found') })
    const linked = new Set((await req.db.sql<{ to: string }[]>`SELECT to_page_id AS to FROM page_links WHERE from_page_id = ${pageId}`).map((r) => r.to))
    const found = new Map<string, { title: string; via: string[] }>()
    for (const g of groups) {
      for (const p of g.pages) {
        if (linked.has(p.id)) continue
        const entry = found.get(p.id) ?? found.set(p.id, { title: p.title, via: [] }).get(p.id)!
        entry.via.push(g.intermediate.title)
      }
    }
    if (!found.size) return 'no suggestions'
    return [...found].sort(([, a], [, b]) => b.via.length - a.via.length).slice(0, SUGGESTIONS)
      .map(([id, p]) => `- ${p.title} (${id}) · both link to ${p.via.slice(0, 3).map((t) => `"${t}"`).join(', ')}${p.via.length > 3 ? ` and ${p.via.length - 3} more` : ''} · ${linkTo({ id, title: p.title })}`)
      .join('\n')
  },
}

export const listTemplatesTool: McpTool = {
  name: 'list_templates',
  title: 'List page templates',
  description: 'List the templates you can use, for templateId in create_page.',
  scope: 'read',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  async run(req, app, principal) {
    const templates = await listTemplates(req.db, app.fga, { userId: principal.sub })
    return templates.map((t) => `- ${t.name} (${t.id}) · ${t.scope}`).join('\n') || 'no templates'
  },
}

export const listTagsTool: McpTool = {
  name: 'list_tags',
  title: 'List tags',
  description: 'List tags in use on published pages you can view, in alphabetical order, 20 at most. Pass prefix to look further.',
  scope: 'read',
  inputSchema: { type: 'object', properties: { prefix: { type: 'string' } }, additionalProperties: false },
  async run(req, app, principal, args) {
    const tags = await getSuggestedTags(req.db, app.fga, { q: (args.prefix as string | undefined) ?? '', subject: `user:${principal.sub}` })
    return tags.map((t) => `- ${t.display}`).join('\n') || 'no tags'
  },
}
