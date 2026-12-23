import type { FastifyInstance, FastifyRequest } from 'fastify'
import { filterAuthorized, check } from '@wikistead/authz'
import { getPublished, listPagesFlat, getBacklinks, createPage, flushAndPublishPage, type Page, type Backlink } from '../routes/pages.js'
import { listAllSpaces, type Space } from '../routes/spaces.js'
import { createPageComment, memberCommentActor } from '../routes/comments.js'
import { mcpEditDraft, CollabUnavailableError } from '../collab-mcpedit.js'
import { fillAuthorizedPage, SEARCH_CANDIDATE_LIMIT } from '../search/paginate.js'
import { docName } from '@wikistead/types'
import { openCursor, sealNext, InvalidCursorError } from '../pagination-cursor.js'

// Tools for the built-in assistant. Like routes/mcp.ts, this is a thin adapter over the product's
// authorized functions (fillAuthorizedPage, filterAuthorized, getPublished, listPagesFlat, createPage,
// mcpEditDraft, ...), but it returns their objects directly instead of JSON-RPC text. Neither file
// imports the other.
//
// Write tools are not gated on the `mcpWrite` entitlement. That gate is in the MCP dispatcher. The
// assistant's own gate (entitled/configured/tenantEnabled) is applied by the caller in routes/ai.ts
// and routes/ai-transform.ts. assistant-tools-parity.test.ts checks that tool names match the MCP
// catalogue, with explicit exemptions.

// `kind` separates an authorization refusal, which aborts the whole tool loop so the model cannot
// retry around it, from other failures (validation, not found), which go back to the model as a
// normal tool result. Defaults to 'other'.
export class AssistantToolError extends Error {
  readonly kind: 'authz_denied' | 'other'
  constructor(message: string, kind: 'authz_denied' | 'other' = 'other') {
    super(message)
    this.kind = kind
  }
}
const toolError = (m: string) => new AssistantToolError(m)
// A write refused for lack of permission. Not-found stays uniform and uses the 'other' kind.
const authzError = (m: string) => new AssistantToolError(m, 'authz_denied')

// Same cap as MCP's edit_body. Exported for the undo endpoint in routes/ai-assistant.ts.
export const MAX_EDIT_BODY_CHARS = 256_000

export interface AssistantTool {
  name: string
  scope: 'read' | 'write'
  // The declaration sent to the model. It duplicates routes/mcp.ts's descriptions on purpose.
  description: string
  inputSchema: Record<string, unknown>
  run: (req: FastifyRequest, app: FastifyInstance, args: Record<string, unknown>) => Promise<unknown>
}

// Exported so the assistant's tool list can be enumerated, like the `TOOLS` list in routes/mcp.ts.
export const ASSISTANT_TOOLS: AssistantTool[] = [
  {
    name: 'get_page',
    scope: 'read',
    description: "Fetch a page's title and published Markdown by id. Returns not-found if the page doesn't exist or you cannot view it.",
    inputSchema: { type: 'object', properties: { pageId: { type: 'string', description: 'the page id' } }, required: ['pageId'] },
    async run(req, app, args) {
      const pageId = typeof args.pageId === 'string' ? args.pageId : ''
      if (!pageId) throw toolError('pageId is required')
      try {
        // Return the object getPublished builds. routes/mcp.ts is the one that renders Markdown.
        return await getPublished(req.db, app.fga, { pageId, subject: `user:${req.user!.sub}` })
      } catch (e) {
        if ((e as { statusCode?: number }).statusCode === 404) throw toolError('page not found')
        throw e
      }
    },
  },
  {
    name: 'list_spaces',
    scope: 'read',
    description: 'List the spaces you can access (id + name).',
    inputSchema: { type: 'object', properties: {} },
    async run(req, app): Promise<Space[]> {
      return listAllSpaces(req.db, app.fga, req.user!.sub, req.tenant.id)
    },
  },
  {
    name: 'list_pages',
    scope: 'read',
    description: 'List the pages in a space that you can view (id + title). Returns not-found if you cannot view the space.',
    inputSchema: { type: 'object', properties: { spaceId: { type: 'string', description: 'the space id' }, cursor: { type: 'string', description: 'continue from a previous call' } }, required: ['spaceId'] },
    async run(req, app, args): Promise<{ pages: Page[]; nextCursor: string | null }> {
      const spaceId = typeof args.spaceId === 'string' ? args.spaceId : ''
      if (!spaceId) throw toolError('spaceId is required')
      // listPagesFlat returns 404 if the caller cannot open the space root, like get_page above.
      const scope = `flat-pages:${spaceId}`
      try {
        const cursor = typeof args.cursor === 'string' ? openCursor(args.cursor, req.tenant.id, scope) : undefined
        const listed = await listPagesFlat(req.db, app.fga, {
          spaceId, subject: `user:${req.user!.sub}`,
          ...(cursor ? { cursor } : {}),
        })
        return { pages: listed.pages, nextCursor: sealNext(listed.nextCursor, req.tenant.id, scope) }
      } catch (e) {
        if (e instanceof InvalidCursorError) throw toolError('invalid cursor — call again without it')
        if ((e as { statusCode?: number }).statusCode === 404) throw toolError('space not found')
        throw e
      }
    },
  },
  {
    name: 'get_backlinks',
    scope: 'read',
    description: 'List the pages that link to a given page (id + title). Returns not-found if you cannot view the target page.',
    inputSchema: { type: 'object', properties: { pageId: { type: 'string', description: 'the target page id' } }, required: ['pageId'] },
    async run(req, app, args): Promise<Backlink[]> {
      const pageId = typeof args.pageId === 'string' ? args.pageId : ''
      if (!pageId) throw toolError('pageId is required')
      try {
        return await getBacklinks(req.db, app.fga, { pageId, subject: `user:${req.user!.sub}` })
      } catch (e) {
        if ((e as { statusCode?: number }).statusCode === 404) throw toolError('page not found')
        throw e
      }
    },
  },
  {
    name: 'search',
    scope: 'read',
    description: 'Full-text search across pages you can view (returns the top matches: id + title).',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'the search query' } }, required: ['query'] },
    async run(req, app, args) {
      const q = typeof args.query === 'string' ? args.query.trim() : ''
      if (!q) throw toolError('query is required')
      // Same two stages as MCP search: Meilisearch filters by the denormalized viewer set, then
      // filterAuthorized checks OpenFGA, so a hit the user cannot view is dropped.
      return fillAuthorizedPage(
        (offset, limit) => app.searchDriver.search({ tenantId: req.tenant.id, userId: req.user!.sub, groups: req.user!.groups, q, offset, limit, tenantMember: true }),
        (ids) => filterAuthorized(app.fga, `user:${req.user!.sub}`, 'view', ids),
        { startOffset: 0, windowSize: SEARCH_CANDIDATE_LIMIT },
      )
    },
  },
  {
    name: 'create_page',
    scope: 'write',
    description: 'Create a new draft page in a space (requires edit access to the space). Returns the new page.',
    inputSchema: { type: 'object', properties: { spaceId: { type: 'string' }, title: { type: 'string' } }, required: ['spaceId'] },
    async run(req, app, args): Promise<Page> {
      const spaceId = typeof args.spaceId === 'string' ? args.spaceId : ''
      if (!spaceId) throw toolError('spaceId is required')
      const title = typeof args.title === 'string' ? args.title : undefined
      try {
        return await createPage(req.db, app.fga, app.searchDriver, { tenantId: req.tenant.id, spaceId, userId: req.user!.sub, title, plan: req.tenant.plan })
      } catch (e) {
        const sc = (e as { statusCode?: number }).statusCode
        if (sc === 403 || sc === 404) throw authzError('cannot create a page in that space')
        if ((e as { code?: string }).code === 'storage_quota') throw toolError('storage quota exceeded')
        throw e
      }
    },
  },
  {
    name: 'publish_page',
    scope: 'write',
    description: "Publish a page's current draft (requires edit access). Records a revision; a no-op if nothing changed.",
    inputSchema: { type: 'object', properties: { pageId: { type: 'string' } }, required: ['pageId'] },
    async run(req, app, args) {
      const pageId = typeof args.pageId === 'string' ? args.pageId : ''
      if (!pageId) throw toolError('pageId is required')
      try {
        // The member asked for this publish, so their body mentions notify (same caps).
        return await flushAndPublishPage(
          { db: req.db, fga: app.fga, driver: app.searchDriver, storage: app.storageDriver, valkey: app.valkey },
          { tenantId: req.tenant.id, pageId, subject: `user:${req.user!.sub}`, createdBy: `user:${req.user!.sub}`, plan: req.tenant.plan, mentions: true },
        )
      } catch (e) {
        const sc = (e as { statusCode?: number }).statusCode
        if (sc === 403 || sc === 404) throw authzError('cannot publish that page')
        if ((e as { code?: string }).code === 'storage_quota') throw toolError('storage quota exceeded')
        throw e
      }
    },
  },
  {
    name: 'edit_body',
    scope: 'write',
    description:
      "Edit a page's DRAFT body (requires edit access). op 'append' adds a block at the end; op 'replace_section' " +
      'replaces the section under a heading (by heading text) with new markdown. Edits the live draft; it does not ' +
      'publish — call publish_page to record a public revision.',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string' },
        op: { type: 'string', enum: ['append', 'replace_section'] },
        content: { type: 'string' },
        heading: { type: 'string', description: 'target heading text (required for replace_section)' },
        occurrence: { type: 'integer', minimum: 1, description: 'which one, when several headings read the same (1 is the first)' },
      },
      required: ['pageId', 'op', 'content'],
    },
    async run(req, app, args) {
      const pageId = typeof args.pageId === 'string' ? args.pageId : ''
      const op = args.op === 'append' || args.op === 'replace_section' ? args.op : null
      const content = typeof args.content === 'string' ? args.content : ''
      const heading = typeof args.heading === 'string' ? args.heading : undefined
      if (!pageId) throw toolError('pageId is required')
      if (!op) throw toolError("op must be 'append' or 'replace_section'")
      if (!content.trim()) throw toolError('content is required')
      if (op === 'replace_section' && !heading?.trim()) throw toolError('heading is required for replace_section')
      if (args.occurrence !== undefined && !(Number.isInteger(args.occurrence) && (args.occurrence as number) >= 1)) throw toolError('occurrence must be a whole number from 1')
      const occurrence = args.occurrence as number | undefined
      if (content.length > MAX_EDIT_BODY_CHARS) throw toolError('content is too large')
      // Check OpenFGA `edit` before dispatching to collab, which checks it again.
      const allowed = await check(app.fga, `user:${req.user!.sub}`, 'edit', { type: 'page', id: pageId })
      if (!allowed) throw authzError('cannot edit that page')
      let result
      try {
        result = await mcpEditDraft(app.valkey, docName(req.tenant.id, pageId), {
          op, content, heading, occurrence, user: `user:${req.user!.sub}`, tenant: req.tenant.id, sizeCap: MAX_EDIT_BODY_CHARS,
        })
      } catch (e) {
        if (e instanceof CollabUnavailableError) throw toolError('the page is not open for editing right now; please retry')
        throw e
      }
      // The collab server's own check can still refuse if permission was revoked in between.
      if (!result.ok) throw result.error === 'forbidden' ? authzError('cannot edit that page') : toolError(result.error ?? 'edit failed')
      // `before`/`after` come from the collab server's snapshot of the same transaction and are
      // passed through for the assistant panel's diff preview and undo.
      return result
    },
  },
  {
    name: 'create_comment',
    scope: 'write',
    description: 'Add a page-level comment to a page (requires comment access). Returns the thread id.',
    inputSchema: { type: 'object', properties: { pageId: { type: 'string' }, body: { type: 'string' } }, required: ['pageId', 'body'] },
    async run(req, app, args) {
      const pageId = typeof args.pageId === 'string' ? args.pageId : ''
      const body = typeof args.body === 'string' ? args.body : ''
      if (!pageId) throw toolError('pageId is required')
      if (!body.trim()) throw toolError('body is required')
      try {
        return await createPageComment({ db: req.db, fga: app.fga }, { tenantId: req.tenant.id, pageId, actor: memberCommentActor(req.user!.sub), body, log: req.log })
      } catch (e) {
        const sc = (e as { statusCode?: number }).statusCode
        if (sc === 403 || sc === 404) throw authzError('cannot comment on that page')
        if (sc === 400) throw toolError('body is required')
        throw e
      }
    },
  },
]
