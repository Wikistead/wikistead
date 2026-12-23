import type { FastifyInstance, FastifyRequest } from 'fastify'
import { checkNotation, extractHeadingsFromMarkdown, findSectionsByTitle } from '@wikistead/macro-render'
import type { McpPrincipal } from '../auth/mcp-request-auth.js'
import { getDraft, getPublished } from '../routes/pages.js'
import { getRevisionContent } from '../routes/revisions.js'
import { extensionMacroNames, warningsText } from './body.js'
import { unifiedDiff } from './diff.js'
import { isId, statusOf, toolError, type McpTool } from './tool.js'

// Reading one page: the published text, the draft, or an earlier version, each through the service
// that owns it and its own gate.

const MAX_CHARS = 256_000

/** `body` is null when the page has never been published. */
async function readVersion(
  req: FastifyRequest, app: FastifyInstance, principal: McpPrincipal, pageId: string, version: string,
): Promise<{ title: string; body: string | null }> {
  const subject = `user:${principal.sub}`
  const orNotFound = (message: string) => (e: unknown): never => { throw statusOf(e) === 404 ? toolError(message) : e }
  if (version === 'draft') {
    const d = await getDraft({ db: req.db, fga: app.fga, valkey: app.valkey }, { tenantId: principal.tenantId, pageId, subject })
      .catch(orNotFound('page not found'))
    return { title: d.title, body: d.draftMd }
  }
  // Check `view` on the page first, so "version not found" is only returned to someone who can open it.
  const page = await getPublished(req.db, app.fga, { pageId, subject }).catch(orNotFound('page not found'))
  if (version === 'published') return { title: page.title, body: page.publishedMd }
  const { content } = await getRevisionContent(req.db, app.fga, app.storageDriver, { pageId, revId: version, userId: principal.sub, plan: req.tenant.plan })
    .catch(orNotFound('version not found'))
  return { title: page.title, body: content }
}

function versionArg(name: string, value: unknown, fallback: string): string {
  if (value === undefined) return fallback
  if (!isId(value)) throw toolError(`${name} must be 'published', 'draft' or a version id`)
  return value
}

const cut = (text: string, notice: string): string =>
  text.length <= MAX_CHARS ? text : `${text.slice(0, MAX_CHARS)}\n\n(cut at ${MAX_CHARS} characters; ${notice})`

const VERSION = { type: 'string', description: "'published' (default), 'draft' (needs edit access) or a version id" } as const

export const getPageTool: McpTool = {
  name: 'get_page',
  title: 'Read a page',
  description: "Read a page's title and Markdown: the published text, the draft or an earlier version. For a long page, get the outline first, then one heading.",
  scope: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      pageId: { type: 'string', description: 'the page id' },
      version: VERSION,
      format: { type: 'string', enum: ['markdown', 'outline'], description: "'outline' returns the headings only" },
      heading: { type: 'string', description: 'return only the section under this heading' },
    },
    required: ['pageId'],
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const version = versionArg('version', args.version, 'published')
    const { title, body } = await readVersion(req, app, principal, args.pageId as string, version)
    if (body === null) return `# ${title}\n\n(no published content)`
    const heading = args.heading as string | undefined
    let text = body
    if (heading?.trim()) {
      const sections = findSectionsByTitle(body, heading)
      if (!sections.length) throw toolError('no section has that heading')
      text = sections.map((s, i) => (sections.length > 1 ? `(section ${i + 1} of ${sections.length} with this heading)\n` : '') + body.slice(s.from, s.to).trimEnd()).join('\n\n')
    }
    if (args.format === 'outline') {
      text = extractHeadingsFromMarkdown(text).map((h) => `${'#'.repeat(h.level)} ${h.text}`).join('\n') || '(no headings)'
    }
    return `# ${title}\n\n${cut(text, "pass heading to read one section, or format 'outline' to list the headings")}`
  },
}

export const diffPageTool: McpTool = {
  name: 'diff_page',
  title: 'Compare two versions of a page',
  description: 'Show what differs between two versions of a page as a line diff. By default: what publishing the draft would change (needs edit access), with any notation warnings.',
  scope: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      pageId: { type: 'string' },
      from: { type: 'string', description: "'published' (default), 'draft' or a version id" },
      to: { type: 'string', description: "'draft' (default), 'published' or a version id" },
    },
    required: ['pageId'],
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const pageId = args.pageId as string
    const from = await readVersion(req, app, principal, pageId, versionArg('from', args.from, 'published'))
    const toVersion = versionArg('to', args.to, 'draft')
    const to = await readVersion(req, app, principal, pageId, toVersion)
    const diff = cut(unifiedDiff(from.body ?? '', to.body ?? ''), 'read the page itself for the rest') || 'no differences'
    return diff + (toVersion === 'draft' ? warningsText(checkNotation(to.body ?? '', await extensionMacroNames(req.db.sql))) : '')
  },
}
