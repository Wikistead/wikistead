// Page-level and inline comments, stored in Postgres (not in the page Y.Text). Reading requires
// page#view and writing requires page#comment. Comments create no FGA tuples of their own.
//
// Share-link guests may comment when the space has comments open (`space#comment_open`), which the FGA
// model resolves into page#comment. A guest without view gets 404. See guest-comment.test.ts.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Sql } from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import { check } from '@wikistead/authz'
import { subsWhoCanViewPage } from '../mention-viewers.js'
import { emit } from '@wikistead/events'
import type { TenantDb } from '../db/index.js'
import { principalForPage } from './pages.js'
import { fanOutFeedEvent, fanOutMention } from './notifications.js'
import { resolveAuthorIdentities, authorFields } from '../author-identity.js'
import { problem, problemFromLegacy } from '../problem.js'
import { openCursor, sealNext, limitParam } from '../pagination-cursor.js'

// A member (user:<sub>) or a guest (share_link:<id>). `subject` is the FGA principal. `authorId` is the
// stored author, a member's sub or a guest label that cannot collide with one. `memberSub` is null for
// guests, who cannot @mention and are never admins.
export interface CommentActor {
  subject: string
  authorId: string
  memberSub: string | null
  context?: { current_time: string }
  shareLinkId?: string | null
}
export const memberCommentActor = (sub: string): CommentActor => ({ subject: `user:${sub}`, authorId: sub, memberSub: sub })

export interface CommentDeps { db: TenantDb; fga: OpenFgaClient }

// Access check for every comment operation, used by the routes, MCP and the assistant. Without view the
// answer is 404 so the page's existence is not revealed. Only then does a write get 403 for lacking comment.
export async function assertCommentAccess(fga: OpenFgaClient, actor: CommentActor, pageId: string, cap: 'view' | 'comment'): Promise<void> {
  const ref = { type: 'page', id: pageId } as const
  if (!(await check(fga, actor.subject, 'view', ref, actor.context))) throw notFound()
  if (cap === 'comment' && !(await check(fga, actor.subject, 'comment', ref, actor.context))) {
    throw Object.assign(new Error('forbidden'), { statusCode: 403, code: 'comment_required' })
  }
}
const notFound = () => Object.assign(new Error('not found'), { statusCode: 404, code: 'not_found' })

function commentBody(raw: string | undefined): string {
  const body = raw?.trim()
  if (!body) throw Object.assign(new Error('empty comment'), { statusCode: 400 })
  return body
}

interface CommentWrite { tenantId: string; actor: CommentActor; body: string | undefined; mentions?: string[]; log?: { warn: (o: object, msg: string) => void } }

// Side effects of every new comment: the feed event (same transaction), the webhook event and @mention
// notifications. The feed helper skips unpublished pages. The feed actor is the prefixed principal so
// the fan-out can exclude the author.
async function writeComment<T extends { threadId: string }>(
  deps: CommentDeps, pageId: string, body: string, args: CommentWrite, insert: (tx: Sql) => Promise<T>,
): Promise<T> {
  const { actor } = args
  const [pg] = await deps.db.sql<[{ published_at: Date | null; space_id: string }?]>`
    SELECT published_at, space_id FROM pages WHERE id = ${pageId}`
  const row = await deps.db.tx(async (tx) => {
    const r = await insert(tx)
    await fanOutFeedEvent(tx, {
      tenantId: args.tenantId, eventType: 'comment.created', pageId, spaceId: pg?.space_id ?? null,
      actor: actor.memberSub ? `user:${actor.memberSub}` : actor.authorId, publishedAt: pg?.published_at ?? null,
      shareLinkId: actor.shareLinkId ?? null, log: args.log,
    })
    return r
  })
  emit({ type: 'comment.created', tenantId: args.tenantId, actorId: actor.authorId, pageId, threadId: row.threadId })
  await notifyMentions(deps, { tenantId: args.tenantId, pageId, spaceId: pg?.space_id ?? null, memberSub: actor.memberSub, mentions: args.mentions, body })
  return row
}

/** Start a thread on a page (page-level, or inline with an anchor) with its first comment. */
export async function createPageComment(
  deps: CommentDeps,
  args: CommentWrite & { pageId: string; kind?: string; anchorStart?: Buffer | null; anchorEnd?: Buffer | null; quotedText?: string | null },
): Promise<{ threadId: string }> {
  await assertCommentAccess(deps.fga, args.actor, args.pageId, 'comment')
  const body = commentBody(args.body)
  return writeComment(deps, args.pageId, body, args, async (tx) => {
    const [t] = await tx<[{ id: string }]>`
      INSERT INTO comment_threads (tenant_id, page_id, kind, anchor_start, anchor_end, quoted_text, created_by)
      VALUES (${args.tenantId}, ${args.pageId}, ${args.kind === 'inline' ? 'inline' : 'page'}, ${args.anchorStart ?? null}, ${args.anchorEnd ?? null}, ${args.quotedText ?? null}, ${args.actor.authorId})
      RETURNING id`
    await tx`INSERT INTO comments (tenant_id, thread_id, body, author_sub) VALUES (${args.tenantId}, ${t.id}, ${body}, ${args.actor.authorId})`
    return { threadId: t.id }
  })
}

/** Reply to a thread. The gate is `comment` on the page the thread is on. */
export async function replyToThread(
  deps: CommentDeps, args: CommentWrite & { threadId: string; pageId?: string },
): Promise<{ threadId: string; commentId: string }> {
  const { pageId } = await threadPage(deps.db, args.threadId, args.pageId)
  await assertCommentAccess(deps.fga, args.actor, pageId, 'comment')
  const body = commentBody(args.body)
  return writeComment(deps, pageId, body, args, async (tx) => {
    const [row] = await tx<[{ id: string }]>`
      INSERT INTO comments (tenant_id, thread_id, body, author_sub) VALUES (${args.tenantId}, ${args.threadId}, ${body}, ${args.actor.authorId}) RETURNING id`
    return { threadId: args.threadId, commentId: row.id }
  })
}

interface ThreadRow {
  id: string; page_id: string; kind: string; anchor_start: Buffer | null; anchor_end: Buffer | null
  quoted_text: string | null; status: string; created_by: string; created_at: Date
  resolved_by: string | null; resolved_at: Date | null
}
interface CommentRow { id: string; thread_id: string; body: string; author_sub: string; created_at: Date; edited_at: Date | null }

const b64 = (b: Buffer | null) => (b ? b.toString('base64') : null)

// Threads are paged newest-activity first. The cursor is the (last_activity, thread_id) of the oldest
// loaded thread. A malformed cursor restarts from the newest page.
const COMMENT_PAGE_SIZE = 30
// The timestamp is an epoch numeric: an ISO string would truncate microseconds and skip threads on this
// descending walk. The route seals the cursor before returning it.
function encodeCommentCursor(activityEpoch: string, id: string): string {
  return `${activityEpoch}\x00${id}`
}
function decodeCommentCursor(cursor: string | undefined): { activity: string; id: string } | null {
  if (!cursor) return null
  try {
    const [activity, id] = cursor.split('\x00')
    if (!activity || !id) return null
    // Older cursors carry an ISO string. Convert it so in-progress paging keeps working.
    const n = Number(activity)
    if (Number.isFinite(n)) return { activity: String(n), id }
    const parsed = Date.parse(activity)
    return Number.isNaN(parsed) ? null : { activity: String(parsed / 1000), id }
  } catch { return null }
}

// The actor behind an HTTP request. A guest's subject is the bare share_link, so assertCommentAccess
// decides access for every kind of link. Guests are stored as a pseudonymous `anon:<id>` (or
// `guest:<shareLinkId>` for older tokens).
function requestActor(req: FastifyRequest): CommentActor {
  const p = principalForPage(req, '') // identity only: no page is consulted
  return {
    subject: p.subject, authorId: req.user ? req.user.sub : p.createdBy, memberSub: req.user?.sub ?? null, context: p.context,
    shareLinkId: req.user ? null : (req.guest?.shareLinkId ?? null),
  }
}

async function requirePage(req: FastifyRequest, pageId: string, cap: 'view' | 'comment'): Promise<CommentActor> {
  const actor = requestActor(req)
  await assertCommentAccess(req.server.fga, actor, pageId, cap)
  return actor
}

async function isTenantAdmin(req: FastifyRequest): Promise<boolean> {
  const { allowed } = await req.server.fga.check({ user: `user:${req.user.sub}`, relation: 'admin', object: `tenant:${req.tenant.id}` })
  return !!allowed
}

interface MentionTarget { sub: string; memberId: string; displayName: string | null; email: string | null }

// @mention candidates are tenant members who can view the page. Members without view are excluded from
// both autocomplete and notifications, since a notification would reveal the page's title.
/** How many members one mention lookup may consider, and how many it may answer with. */
export const MENTION_CANDIDATE_SCAN = 100
export const MENTION_RESULT_LIMIT = 20

export async function mentionableViewers(
  deps: CommentDeps,
  pageId: string,
  // `null` = no cap. The notify path needs the full roster, or mentions of members outside the cap
  // would be dropped. The cap is for the autocomplete route.
  opts: { q?: string; scan?: number | null } = {},
): Promise<MentionTarget[]> {
  const q = opts.q ?? ''
  const scan = opts.scan === undefined ? MENTION_CANDIDATE_SCAN : opts.scan
  // Note: keep the SQL bound keyword out of comments here, because a test reads this function's source to
  // check the query is bounded.
  //
  // The scan is wider than the result because the view filter below removes members. It also caps
  // the FGA fan-out.
  const term = q.trim()
  const members = await deps.db.sql<{ id: string; sub: string; display_name: string | null; email: string | null }[]>`
    SELECT id, sub, display_name, email FROM members
     WHERE deactivated_at IS NULL
       ${term ? deps.db.sql`AND (display_name ILIKE ${'%' + term + '%'} OR sub ILIKE ${'%' + term + '%'})` : deps.db.sql``}
     ORDER BY COALESCE(display_name, sub), sub
     ${scan == null ? deps.db.sql`` : deps.db.sql`LIMIT ${scan}`}`
  if (members.length === 0) return []
  // Shared with the page-body mention drain (fails closed per member).
  const canView = await subsWhoCanViewPage(deps.fga, pageId, members.map((m) => m.sub))
  const viewable = members.filter((m) => canView.has(m.sub))
  return (scan == null ? viewable : viewable.slice(0, MENTION_RESULT_LIMIT))
    .map((m) => ({ sub: m.sub, memberId: m.id, displayName: m.display_name, email: m.email }))
}

// The composer inserts `@` + the display name without spaces (or the sub). Matching is
// case-insensitive, so `@alice` finds Alice.
export const mentionTagOf = (t: { sub: string; displayName: string | null }): string => (t.displayName ?? t.sub).replace(/\s+/g, '')
const tagOf = (t: { sub: string; displayName: string | null }): string =>
  mentionTagOf(t).toLowerCase()

/** The `@name` tokens in a comment body. Only at a word start, so `alice@example.com` is an email
 *  address and not a mention of `example`. */
function mentionTags(body: string): Set<string> {
  return new Set([...body.matchAll(/(?:^|[\s([{<"'|,;:])@([\p{L}\p{N}._-]{1,64})/gu)].map((m) => m[1]!.toLowerCase()))
}

// The client sends resolved subs. Each is re-checked against mentionableViewers so a forged sub is
// neither notified nor told about the page. Mention emails go through the email outbox, so notification
// settings apply to them and draft mentions stay in-app.
async function notifyMentions(
  deps: CommentDeps,
  args: { tenantId: string; pageId: string; spaceId: string | null; memberSub: string | null; mentions: string[] | undefined; body: string },
): Promise<void> {
  const { pageId, memberSub, mentions, body } = args
  if (!memberSub) return // guests cannot @mention
  const typed = mentionTags(body)
  if (!mentions?.length && typed.size === 0) return
  const allowed = await mentionableViewers(deps, pageId, { scan: null })
  // Also read the tags in the body: the client's list only has names picked from autocomplete, so a
  // typed `@Alice` would otherwise be missed.
  const wanted = new Set([...(mentions ?? []), ...allowed.filter((t) => typed.has(tagOf(t))).map((t) => t.sub)])
  // Drafts are included here since every recipient can view the page. The email drain skips drafts.
  const inApp = allowed.filter((t) => wanted.has(t.sub) && t.sub !== memberSub).map((t) => t.sub)
  if (inApp.length) {
    await deps.db.tx((tx) => fanOutMention(tx, { tenantId: args.tenantId, pageId, spaceId: args.spaceId, actor: `user:${memberSub}`, recipientSubs: inApp }))
  }
}

// The page a thread belongs to, which access checks run against. With `onPage`, a thread on another
// page is treated as missing.
async function threadPage(db: TenantDb, threadId: string, onPage?: string): Promise<{ pageId: string }> {
  const [row] = await db.sql<[{ page_id: string }?]>`SELECT page_id FROM comment_threads WHERE id = ${threadId}`
  if (!row || (onPage !== undefined && row.page_id !== onPage)) throw notFound()
  return { pageId: row.page_id }
}

/** Resolve or reopen a thread. Any commenter may, and the actor is recorded in resolved_by. */
export async function setThreadResolved(
  deps: CommentDeps, args: { threadId: string; pageId?: string; actor: CommentActor; resolved: boolean },
): Promise<void> {
  const { pageId } = await threadPage(deps.db, args.threadId, args.pageId)
  await assertCommentAccess(deps.fga, args.actor, pageId, 'comment')
  if (args.resolved) {
    await deps.db.sql`UPDATE comment_threads SET status = 'resolved', resolved_by = ${args.actor.authorId}, resolved_at = now() WHERE id = ${args.threadId}`
  } else {
    await deps.db.sql`UPDATE comment_threads SET status = 'open', resolved_by = NULL, resolved_at = NULL WHERE id = ${args.threadId}`
  }
}

export interface CommentThread {
  id: string; kind: string; status: string; quotedText: string | null; anchorStart: string | null; anchorEnd: string | null
  createdBy: string; createdByName: string | null; createdByHasAvatar: boolean; createdAt: Date
  resolvedBy: string | null; resolvedAt: Date | null; lastActivity: Date
  comments: { id: string; body: string; authorSub: string; authorName: string | null; authorHasAvatar: boolean; createdAt: Date; editedAt: Date | null; mentionNames?: Record<string, string> }[]
}

// A body holds a mention as `@` + the name without its spaces. For a member reading the thread, this gives the
// name as written for each such tag. A tag two different names share is left alone.
async function mentionNamesFor(db: TenantDb, bodies: string[]): Promise<Map<string, string>> {
  const tags = [...new Set(bodies.flatMap((b) => [...mentionTags(b)]))]
  const names = new Map<string, string>()
  if (tags.length === 0) return names
  const rows = await db.sql<{ tag: string; names: string[] }[]>`
    SELECT lower(regexp_replace(display_name, '\\s+', '', 'g')) AS tag, array_agg(DISTINCT display_name) AS names
      FROM members
     WHERE deactivated_at IS NULL AND lower(regexp_replace(display_name, '\\s+', '', 'g')) = ANY(${tags})
     GROUP BY 1`
  for (const r of rows) if (r.names.length === 1 && /\s/.test(r.names[0]!)) names.set(r.tag, r.names[0]!)
  return names
}

/**
 * A page's threads (+ non-deleted comments), `view`-gated, most recent activity first. `cursor` is the raw position.
 * An inline comment stores the text it was placed on, which can be unpublished. A reader without `edit` gets that
 * quote only when the published page contains it.
 */
export async function listCommentThreads(
  deps: CommentDeps, args: { tenantId: string; pageId: string; actor: CommentActor; cursor?: string; limit?: number; status?: 'open' | 'resolved' },
): Promise<{ threads: CommentThread[]; nextCursor: string | null }> {
  const { db } = deps
  await assertCommentAccess(deps.fga, args.actor, args.pageId, 'view')
  // Ordered by latest non-deleted comment, newest first. Threads with no remaining comments are excluded.
  const cursor = decodeCommentCursor(args.cursor)
  const pageSize = Math.min(100, Math.max(1, args.limit ?? COMMENT_PAGE_SIZE))
  const threads = await db.sql<(ThreadRow & { last_activity: Date; cursor_at: string })[]>`
    SELECT t.id, t.page_id, t.kind, t.anchor_start, t.anchor_end, t.quoted_text, t.status, t.created_by, t.created_at, t.resolved_by, t.resolved_at,
           la.last_activity, extract(epoch from la.last_activity)::text AS cursor_at
    FROM comment_threads t
    JOIN LATERAL (SELECT max(created_at) AS last_activity FROM comments c WHERE c.thread_id = t.id AND c.deleted_at IS NULL) la ON true
    WHERE t.page_id = ${args.pageId} AND la.last_activity IS NOT NULL
      ${args.status ? db.sql`AND t.status = ${args.status}` : db.sql``}
      ${cursor ? db.sql`AND (la.last_activity, t.id) < (to_timestamp(${cursor.activity}::numeric), ${cursor.id})` : db.sql``}
    ORDER BY la.last_activity DESC, t.id DESC
    LIMIT ${pageSize + 1}`
  const hasMore = threads.length > pageSize
  const page = hasMore ? threads.slice(0, pageSize) : threads
  const threadIds = page.map((t) => t.id)
  const rows = threadIds.length
    ? await db.sql<CommentRow[]>`
        SELECT id, thread_id, body, author_sub, created_at, edited_at
        FROM comments WHERE deleted_at IS NULL AND thread_id = ANY(${threadIds}) ORDER BY created_at`
    : []
  const byThread = new Map<string, CommentRow[]>()
  for (const c of rows) (byThread.get(c.thread_id) ?? byThread.set(c.thread_id, []).get(c.thread_id)!).push(c)
  const oldest = page[page.length - 1]
  const mayReadDraft = page.some((t) => t.quoted_text)
    && await check(deps.fga, args.actor.subject, 'edit', { type: 'page', id: args.pageId }, args.actor.context)
  const publishedMd = mayReadDraft ? '' : (await db.sql<[{ published_md: string | null }?]>`SELECT published_md FROM pages WHERE id = ${args.pageId}`)[0]?.published_md ?? ''
  const quoteFor = (quote: string | null) => (quote && (mayReadDraft || publishedMd.includes(quote)) ? quote : null)
  // Author names are shown here, including to guests. Resolved on the caller's RLS handle, so
  // authors from another tenant resolve to null.
  const authorIds = await resolveAuthorIdentities(db, [...rows.map((c) => c.author_sub), ...page.map((t) => t.created_by)].filter((s): s is string => s != null))
  // Members only: a guest reads the tag as stored.
  const mentionNames = args.actor.memberSub ? await mentionNamesFor(db, rows.map((c) => c.body)) : new Map<string, string>()
  const namesIn = (body: string): { mentionNames?: Record<string, string> } => {
    const found = [...mentionTags(body)].flatMap((tag) => (mentionNames.has(tag) ? [[tag, mentionNames.get(tag)!] as const] : []))
    return found.length ? { mentionNames: Object.fromEntries(found) } : {}
  }
  return {
    threads: page.map((t) => {
      const tby = authorFields(authorIds, t.created_by)
      return {
        id: t.id, kind: t.kind, status: t.status, quotedText: quoteFor(t.quoted_text),
        anchorStart: b64(t.anchor_start), anchorEnd: b64(t.anchor_end),
        createdBy: t.created_by, createdByName: tby.name, createdByHasAvatar: tby.hasAvatar,
        createdAt: t.created_at, resolvedBy: t.resolved_by, resolvedAt: t.resolved_at,
        lastActivity: t.last_activity,
        comments: (byThread.get(t.id) ?? []).map((c) => {
          const cby = authorFields(authorIds, c.author_sub)
          return { id: c.id, body: c.body, authorSub: c.author_sub, authorName: cby.name, authorHasAvatar: cby.hasAvatar, createdAt: c.created_at, editedAt: c.edited_at, ...namesIn(c.body) }
        }),
      }
    }),
    nextCursor: hasMore && oldest ? encodeCommentCursor(oldest.cursor_at, oldest.id) : null,
  }
}

export async function commentsPlugin(app: FastifyInstance) {
  app.get<{ Params: { pageId: string }; Querystring: { cursor?: string; limit?: string } }>('/pages/:pageId/comments', { config: { guest: 'view' } }, async (req) => {
    const actor = requestActor(req)
    // `canModify` mirrors the edit/delete checks (author or tenant admin) so the UI hides those actions.
    const isAdmin = req.user ? await isTenantAdmin(req) : false
    const { threads, nextCursor } = await listCommentThreads({ db: req.db, fga: app.fga }, {
      tenantId: req.tenant.id, pageId: req.params.pageId, actor,
      cursor: openCursor(req.query.cursor, req.tenant.id, `comments:${req.params.pageId}`), limit: limitParam(req.query.limit),
    })
    return {
      threads: threads.map((t) => ({ ...t, comments: t.comments.map((c) => ({ ...c, canModify: c.authorSub === actor.authorId || isAdmin })) })),
      hasMore: nextCursor !== null,
      nextCursor: sealNext(nextCursor, req.tenant.id, `comments:${req.params.pageId}`),
    }
  })

  // @mention autocomplete: members who can view the page, without email or role. Requires page#comment.
  app.get<{ Params: { pageId: string }; Querystring: { q?: string } }>('/pages/:pageId/mentionable', async (req) => {
    await requirePage(req, req.params.pageId, 'comment')
    const targets = await mentionableViewers({ db: req.db, fga: app.fga }, req.params.pageId, { q: req.query?.q ?? '' })
    // Body mentions link to the opaque `memberId` (the sub is never linked).
    return { members: targets.map((t) => ({ sub: t.sub, memberId: t.memberId, displayName: t.displayName })) }
  })

  app.post<{ Params: { pageId: string }; Body: { body?: string; kind?: string; anchorStart?: string; anchorEnd?: string; quotedText?: string; mentions?: string[] } }>(
    '/pages/:pageId/comments',
    { config: { guest: 'view' } },
    async (req, reply) => {
      const thread = await createPageComment({ db: req.db, fga: app.fga }, {
        tenantId: req.tenant.id, pageId: req.params.pageId, actor: requestActor(req),
        body: req.body?.body, kind: req.body?.kind, quotedText: req.body?.quotedText ?? null,
        anchorStart: req.body?.anchorStart ? Buffer.from(req.body.anchorStart, 'base64') : null,
        anchorEnd: req.body?.anchorEnd ? Buffer.from(req.body.anchorEnd, 'base64') : null,
        mentions: req.body?.mentions, log: req.log,
      })
      return reply.code(201).send({ threadId: thread.threadId })
    },
  )

  app.post<{ Params: { threadId: string }; Body: { body?: string; mentions?: string[] } }>('/comments/threads/:threadId/comments', { config: { guest: 'view' } }, async (req, reply) => {
    const c = await replyToThread({ db: req.db, fga: app.fga }, {
      tenantId: req.tenant.id, threadId: req.params.threadId, actor: requestActor(req),
      body: req.body?.body, mentions: req.body?.mentions, log: req.log,
    })
    return reply.code(201).send({ commentId: c.commentId })
  })

  // Edit a comment. Author only, so admins cannot rewrite other people's comments. The author is compared
  // through the resolved principal because guests have no `req.user.sub`.
  app.patch<{ Params: { commentId: string }; Body: { body?: string } }>('/comments/:commentId', { config: { guest: 'view' } }, async (req, reply) => {
    const [row] = await req.db.sql<[{ author_sub: string; thread_id: string }?]>`
      SELECT author_sub, thread_id FROM comments WHERE id = ${req.params.commentId} AND deleted_at IS NULL`
    if (!row) return problem(reply, 404, 'not_found', 'not found')
    const page = await threadPage(req.db, row.thread_id)
    const actor = await requirePage(req, page.pageId, 'view') // view floor + principal
    if (row.author_sub !== actor.authorId) return problem(reply, 403, 'author_only', 'not the author')
    const body = req.body?.body?.trim()
    if (!body) return problemFromLegacy(reply, 400, 'empty comment')
    await req.db.sql`UPDATE comments SET body = ${body}, edited_at = now() WHERE id = ${req.params.commentId}`
    return { ok: true }
  })

  // Soft-delete a comment. Allowed for the author (member or guest) or a tenant admin. Others get 403,
  // or 404 without view on the page.
  app.delete<{ Params: { commentId: string } }>('/comments/:commentId', { config: { guest: 'view' } }, async (req, reply) => {
    const [row] = await req.db.sql<[{ author_sub: string; thread_id: string }?]>`
      SELECT author_sub, thread_id FROM comments WHERE id = ${req.params.commentId} AND deleted_at IS NULL`
    if (!row) return problem(reply, 404, 'not_found', 'not found')
    const page = await threadPage(req.db, row.thread_id)
    const actor = await requirePage(req, page.pageId, 'view') // view floor + principal
    const isAuthor = row.author_sub === actor.authorId
    const isAdmin = req.user ? await isTenantAdmin(req) : false // guests are never tenant admins
    if (!isAuthor && !isAdmin) return problem(reply, 403, 'author_or_admin_required', 'forbidden')
    await req.db.sql`UPDATE comments SET deleted_at = now() WHERE id = ${req.params.commentId}`
    return reply.code(204).send()
  })

  for (const action of ['resolve', 'reopen'] as const) {
    app.post<{ Params: { threadId: string } }>(`/comments/threads/:threadId/${action}`, async (req) => {
      await setThreadResolved({ db: req.db, fga: app.fga }, { threadId: req.params.threadId, actor: requestActor(req), resolved: action === 'resolve' })
      return { ok: true }
    })
  }
}
