import { trashPage } from '../routes/pages.js'
import { hasHiddenRevisions, listRevisions, restoreRevision } from '../routes/revisions.js'
import { InvalidCursorError, openCursor, sealNext } from '../pagination-cursor.js'
import { codeOf, refusal, statusOf, toolError, type McpTool } from './tool.js'

// Going back: the versions of a page, restoring one, and the trash. None of these can delete a page
// for good. That is only possible in the app.

export const listVersionsTool: McpTool = {
  name: 'list_versions',
  title: 'List the versions of a page',
  description: 'List the published versions of a page with their version ids, the newest first. Read one with get_page, compare with diff_page.',
  scope: 'read',
  inputSchema: {
    type: 'object',
    properties: { pageId: { type: 'string' }, cursor: { type: 'string', description: 'continue from a previous call' } },
    required: ['pageId'],
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const pageId = args.pageId as string
    const scope = `revisions:${pageId}`
    const plan = req.tenant.plan
    let page
    try {
      page = await listRevisions(req.db, app.fga, {
        pageId, userId: principal.sub, plan, cursor: args.cursor ? openCursor(args.cursor as string, req.tenant.id, scope) : undefined,
      })
    } catch (e) {
      if (e instanceof InvalidCursorError) throw toolError('invalid cursor — call again without it')
      throw refusal(e, 'page not found')
    }
    const lines = page.revisions.map((r) => `- ${r.title} (${r.id}) · ${r.createdAt.toISOString()} · by ${r.createdByName ?? 'someone'}`)
    const next = sealNext(page.nextCursor, req.tenant.id, scope)
    if (next) lines.push(`(more after ${next} — call again with cursor)`)
    else if (await hasHiddenRevisions(req.db, { pageId, plan })) lines.push('(older versions are outside the history this plan shows)')
    return lines.join('\n') || 'no published versions'
  },
}

export const restoreVersionTool: McpTool = {
  name: 'restore_version',
  title: 'Restore an earlier version of a page',
  description: 'Put an earlier version of a page back and PUBLISH it at once (requires edit access). The version in place now stays in the history. An unpublished draft does not, so this refuses while there is one, unless discardDraft is true.',
  scope: 'write',
  destructive: true,
  inputSchema: {
    type: 'object',
    properties: {
      pageId: { type: 'string' },
      versionId: { type: 'string', description: 'see list_versions' },
      discardDraft: { type: 'boolean', description: 'also throw away unpublished changes' },
    },
    required: ['pageId', 'versionId'],
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const { pageId, versionId, discardDraft } = args as { pageId: string; versionId: string; discardDraft?: boolean }
    try {
      await restoreRevision(req.db, app.fga, app.valkey, app.storageDriver, {
        tenantId: principal.tenantId, pageId, revId: versionId, userId: principal.sub, plan: req.tenant.plan, keepDraft: discardDraft !== true,
      })
    } catch (e) {
      // The service asks for `edit` on the page first, so a 404 is only ever about the version.
      if (statusOf(e) === 404) throw toolError('version not found')
      if (codeOf(e) === 'unpublished_changes') throw toolError('the page has unpublished changes that a restore would throw away; publish them first, or pass discardDraft: true')
      if (statusOf(e) === 409) throw toolError((e as Error).message)
      throw refusal(e, 'cannot restore that page')
    }
    return `restored version ${versionId} of page ${pageId} and published it`
  },
}

export const trashPageTool: McpTool = {
  name: 'trash_page',
  title: 'Move a page to the trash',
  description: 'Move a page to the trash, together with the pages under it (requires delete access). Readers lose it at once. It can be restored in the app for 30 days; no tool deletes a page for good.',
  scope: 'write',
  destructive: true,
  inputSchema: {
    type: 'object',
    properties: { pageId: { type: 'string' }, includeChildren: { type: 'boolean', description: 'needed when the page has pages under it' } },
    required: ['pageId'],
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const { pageId, includeChildren } = args as { pageId: string; includeChildren?: boolean }
    try {
      await trashPage(req.db, app.fga, app.searchDriver, { pageId, userId: principal.sub, onlyIfAlone: includeChildren !== true })
    } catch (e) {
      if (codeOf(e) === 'has_children') {
        const n = (e as { count: number }).count
        throw toolError(`${n} ${n === 1 ? 'page' : 'pages'} under it would go along; pass includeChildren: true to move them too`)
      }
      throw refusal(e, 'cannot move that page to the trash')
    }
    return `moved page ${pageId} to the trash; it can be restored in the app for 30 days`
  },
}
