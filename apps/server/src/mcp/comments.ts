import {
  assertCommentAccess, createPageComment, listCommentThreads, memberCommentActor, mentionableViewers, mentionTagOf,
  replyToThread, setThreadResolved,
} from '../routes/comments.js'
import { findPeople } from '../routes/members.js'
import { InvalidCursorError, openCursor, sealNext } from '../pagination-cursor.js'
import { refusal, statusOf, toolError, type McpTool } from './tool.js'

// Comments and the people to mention in them, through the operations the comment panel runs.

const PEOPLE_LIMIT = 20
const indent = (text: string, by: string) => text.split('\n').join(`\n${by}`)

export const listCommentsTool: McpTool = {
  name: 'list_comments',
  title: 'Read the comments on a page',
  description: 'List the comment threads on a page with their thread ids, the most recently active first.',
  scope: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      pageId: { type: 'string' },
      status: { type: 'string', enum: ['open', 'resolved', 'all'], description: "default 'open'" },
      cursor: { type: 'string', description: 'continue from a previous call' },
    },
    required: ['pageId'],
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const pageId = args.pageId as string
    const status = (args.status ?? 'open') as 'open' | 'resolved' | 'all'
    const scope = `comments:${pageId}`
    let listed
    try {
      listed = await listCommentThreads({ db: req.db, fga: app.fga }, {
        tenantId: principal.tenantId, pageId, actor: memberCommentActor(principal.sub),
        cursor: args.cursor ? openCursor(args.cursor as string, req.tenant.id, scope) : undefined,
        ...(status === 'all' ? {} : { status }),
      })
    } catch (e) {
      if (e instanceof InvalidCursorError) throw toolError('invalid cursor — call again without it')
      throw refusal(e, 'page not found')
    }
    if (!listed.threads.length) return status === 'all' ? 'no comments' : `no ${status} comments`
    const lines = listed.threads.map((t) => {
      const quote = t.quotedText ? ` on "${t.quotedText.replace(/\s+/g, ' ').slice(0, 200)}"` : ''
      const said = t.comments.map((c) => `  - ${c.authorName ?? 'someone'}, ${c.createdAt.toISOString()}: ${indent(c.body, '    ')}`)
      return [`- thread ${t.id} (${t.status})${quote}`, ...said].join('\n')
    })
    const next = sealNext(listed.nextCursor, req.tenant.id, scope)
    return lines.join('\n') + (next ? `\n(more after ${next} — call again with cursor)` : '')
  },
}

export const createCommentTool: McpTool = {
  name: 'create_comment',
  title: 'Comment on a page',
  description: 'Comment on a page, or reply to a thread with threadId (requires comment access). Write @Name to notify someone (see list_people). The body is Markdown — see get_syntax_reference. Returns the thread id.',
  scope: 'write',
  inputSchema: {
    type: 'object',
    properties: { pageId: { type: 'string' }, body: { type: 'string' }, threadId: { type: 'string', description: 'reply to this thread (see list_comments)' } },
    required: ['pageId', 'body'],
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const { pageId, body, threadId } = args as { pageId: string; body: string; threadId?: string }
    const deps = { db: req.db, fga: app.fga }
    const actor = memberCommentActor(principal.sub)
    const write = { tenantId: principal.tenantId, actor, body, log: req.log }
    try {
      if (threadId === undefined) return `added comment (thread ${(await createPageComment(deps, { ...write, pageId })).threadId})`
      // Check the page first so "thread not found" is only returned to someone who may comment there.
      await assertCommentAccess(app.fga, actor, pageId, 'comment')
    } catch (e) {
      throw refusal(e, 'cannot comment on that page')
    }
    try {
      await replyToThread(deps, { ...write, pageId, threadId })
      return `replied (thread ${threadId})`
    } catch (e) {
      throw refusal(e, 'thread not found')
    }
  },
}

export const resolveCommentTool: McpTool = {
  name: 'resolve_comment',
  title: 'Resolve or reopen a comment thread',
  description: 'Mark a comment thread as resolved, or reopen it (requires comment access).',
  scope: 'write',
  inputSchema: {
    type: 'object',
    properties: { pageId: { type: 'string' }, threadId: { type: 'string' }, resolved: { type: 'boolean', description: 'false reopens it' } },
    required: ['pageId', 'threadId', 'resolved'],
    additionalProperties: false,
  },
  async run(req, app, principal, args) {
    const { pageId, threadId, resolved } = args as { pageId: string; threadId: string; resolved: boolean }
    try {
      await setThreadResolved({ db: req.db, fga: app.fga }, { threadId, pageId, actor: memberCommentActor(principal.sub), resolved })
      return `${resolved ? 'resolved' : 'reopened'} thread ${threadId}`
    } catch (e) {
      throw refusal(e, 'thread not found')
    }
  },
}

export const listPeopleTool: McpTool = {
  name: 'list_people',
  title: 'Find people to mention',
  description: 'Find people by name. With pageId: those you can mention in a comment there. Without it: the whole workspace, for its admins only.',
  scope: 'read',
  inputSchema: { type: 'object', properties: { pageId: { type: 'string' }, query: { type: 'string', description: 'part of a name' } }, additionalProperties: false },
  async run(req, app, principal, args) {
    const pageId = args.pageId as string | undefined
    const q = (args.query as string | undefined) ?? ''
    let people: { sub: string; displayName: string | null }[]
    if (pageId !== undefined) {
      try {
        await assertCommentAccess(app.fga, memberCommentActor(principal.sub), pageId, 'comment')
      } catch (e) { throw refusal(e, 'page not found') }
      people = await mentionableViewers({ db: req.db, fga: app.fga }, pageId, { q })
    } else {
      try {
        people = await findPeople(req.db, app.fga, { tenantId: principal.tenantId, callerSub: principal.sub, q, limit: PEOPLE_LIMIT })
      } catch (e) {
        if (statusOf(e) === 403) throw toolError('a page id is required')
        throw e
      }
    }
    // Omit the email address, which the mention list carries only for notification mail.
    if (!people.length) return 'no matching people'
    return people.map((p) => `- ${p.displayName ?? p.sub} (${p.sub}) · mention as @${mentionTagOf(p)}`).join('\n')
  },
}
