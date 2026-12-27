import { displayName } from '../display-name.js'
import { createPage, movePage, updatePage } from '../routes/pages.js'
import { createSpace } from '../routes/spaces.js'
import { editBody, extensionMacroNames, MAX_BODY_CHARS, newWarnings, warningsText } from './body.js'
import { codeOf, refusal, statusOf, ToolError, toolError, type McpTool } from './tool.js'

// Creating and arranging pages. Each tool calls the same function the app does.

export const createPageTool: McpTool = {
  name: 'create_page',
  title: 'Create a page',
  description: 'Create a new draft page in a space (requires edit access to the space), under a parent page if you name one, with its body or a template. Readers see it after publish_page. Returns the new page id.',
  scope: 'write',
  inputSchema: {
    type: 'object',
    properties: {
      spaceId: { type: 'string' },
      title: { type: 'string' },
      parentId: { type: 'string', description: 'the page to put it under' },
      content: { type: 'string', description: 'the body, in Markdown (see get_syntax_reference)' },
      templateId: { type: 'string', description: 'start from a template instead of content (see list_templates)' },
    },
    required: ['spaceId'],
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const { spaceId, parentId, templateId } = args as { spaceId: string; parentId?: string; templateId?: string }
    const content = args.content as string | undefined
    if (templateId && content !== undefined) throw toolError('pass content or templateId, not both')
    if (content !== undefined && content.length > MAX_BODY_CHARS) throw toolError('content is too large')
    let id: string
    try {
      const title = (args.title as string | undefined)?.trim() ? displayName(args.title, 'title') : undefined
      const page = await createPage(req.db, app.fga, app.searchDriver, { tenantId: principal.tenantId, spaceId, userId: principal.sub, title, parentId, templateId, plan: req.tenant.plan, storage: app.storageDriver })
      id = page.id
    } catch (e) {
      // createPage asks for `edit` on the space first, so its 404 is about the template and its 400 about the parent.
      if (statusOf(e) === 404) throw toolError('template not found')
      if ((e as Error).message === 'parent not in space') throw toolError('parent page not found')
      throw refusal(e, 'cannot create a page in that space')
    }
    if (!content?.trim()) return `created page ${id}`
    let warnings: string
    try {
      warnings = warningsText(newWarnings(await editBody(app, principal, id, { op: 'append', content }), await extensionMacroNames(req.db.sql)))
    } catch (e) {
      // The page was created. Report it so a retry does not create a second one.
      if (!(e instanceof ToolError)) req.log.error({ err: e }, 'mcp create_page: the body was not written')
      const why = e instanceof ToolError ? e.message : 'internal error'
      return `created page ${id}, but its body was not written (${why}). Write it with edit_body; do not create the page again.`
    }
    return `created page ${id}${warnings}`
  },
}

export const renamePageTool: McpTool = {
  name: 'rename_page',
  title: 'Rename a page',
  description: "Change a page's title (requires edit access). Readers see it at once.",
  scope: 'write',
  inputSchema: { type: 'object', properties: { pageId: { type: 'string' }, title: { type: 'string' } }, required: ['pageId', 'title'], additionalProperties: false },
  async run(req, app, principal, args) {
    try {
      const page = await updatePage(req.db, app.fga, app.searchDriver, { pageId: args.pageId as string, userId: principal.sub, title: args.title as string })
      return `renamed page ${page.id} to "${page.title}"`
    } catch (e) {
      throw refusal(e, 'cannot rename that page')
    }
  },
}

export const movePageTool: McpTool = {
  name: 'move_page',
  title: 'Move a page',
  description: 'Move a page and the pages under it: to another parent, to another position, or to another space. Moving can change who can read it. Another space needs manage access to the page and edit access to the space.',
  scope: 'write',
  destructive: true,
  inputSchema: {
    type: 'object',
    properties: {
      pageId: { type: 'string' },
      parentId: { type: ['string', 'null'], description: 'the new parent; null for the top level; leave out to keep it' },
      afterId: { type: ['string', 'null'], description: 'the page it should follow; null for the first position' },
      spaceId: { type: 'string', description: 'the destination space, if it changes' },
    },
    required: ['pageId'],
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const { pageId, parentId, afterId, spaceId } = args as { pageId: string; parentId?: string | null; afterId?: string | null; spaceId?: string }
    if (parentId === undefined && afterId === undefined && spaceId === undefined) throw toolError('pass parentId, afterId or spaceId')
    const spaceOf = async () => (await req.db.sql<[{ id: string; name: string }?]>`
      SELECT s.id, s.name FROM pages p JOIN spaces s ON s.id = p.space_id WHERE p.id = ${pageId}`)[0]
    const before = await spaceOf()
    let page
    try {
      page = await movePage(req.db, app.fga, app.searchDriver, { pageId, userId: principal.sub, parentId, afterId, spaceId })
    } catch (e) {
      if ((e as Error).message === 'parent not found') throw toolError('parent page not found')
      throw refusal(e, 'cannot move that page')
    }
    const after = await spaceOf()
    // Moving across spaces changes who can read the page, so report the destination.
    if (after && after.id !== before?.id) return `moved page ${page.id} to the space "${after.name}" (${after.id})`
    return `moved page ${page.id}`
  },
}

export const createSpaceTool: McpTool = {
  name: 'create_space',
  title: 'Create a space',
  description: 'Create a new space. The workspace decides who may do this. Returns the new space id.',
  scope: 'write',
  inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false },
  async run(req, app, principal, args) {
    try {
      const space = await createSpace(req.db, app.fga, { tenantId: principal.tenantId, userId: principal.sub, name: args.name as string, plan: req.tenant.plan })
      return `created space "${space.name}" (${space.id})`
    } catch (e) {
      if (statusOf(e) === 403 && codeOf(e) !== 'space_creator') throw toolError('space limit reached')
      throw refusal(e, 'you cannot create spaces in this workspace')
    }
  },
}
