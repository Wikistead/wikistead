import type { FastifyInstance } from 'fastify'
import type { Sql } from 'postgres'
import type IORedis from 'ioredis'
import type { OpenFgaClient } from '@openfga/sdk'
import { check, filterAuthorized } from '@wikistead/authz'
import type { TenantDb } from '../db/index.js'
import { resolveAuthorIdentities, authorFields } from '../author-identity.js'
import { problem } from '../problem.js'
import { openCursor, sealCursor, limitParam } from '../pagination-cursor.js'
import { captureError } from '@wikistead/hooks'
import { readIntEnv } from '../env-number.js'

// Watches, notifications and the cross-space feed. RLS isolates tenants, and every query also filters
// on `member_sub` to isolate members. The read path requires the live resource row and re-checks FGA
// `view` per event, so a feed never shows an unviewable change or a stale title. Member-only routes.

// 'subtree' watches an ancestor page and matches events on every descendant page.
export type WatchResourceType = 'page' | 'space' | 'subtree'
const FANOUT_CAP = 2000
// Bounds the ancestor walk so a cyclic parent chain cannot spin the publish transaction.
const SUBTREE_MAX_DEPTH = 64

// ── Watches (subscriptions) ──────────────────────────────────────────────────

export interface Watch { id: string; resourceType: WatchResourceType; resourceId: string }

// Subscribe. A resource the caller cannot view gets the same 404 as a missing one.
// Idempotent on the (member, resource) unique key.
export async function createWatch(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; memberSub: string; resourceType: WatchResourceType; resourceId: string },
): Promise<Watch> {
  if (args.resourceType !== 'page' && args.resourceType !== 'space' && args.resourceType !== 'subtree') {
    throw Object.assign(new Error('invalid resource type'), { statusCode: 400 })
  }
  const notFound = () => Object.assign(new Error('not found'), { statusCode: 404 })
  // A 'subtree' watch targets the ancestor page, so it is checked like a page watch.
  const [resource] =
    args.resourceType === 'space'
      ? await db.sql<{ id: string }[]>`SELECT id FROM spaces WHERE id = ${args.resourceId}`
      : await db.sql<{ id: string }[]>`SELECT id FROM pages WHERE id = ${args.resourceId}`
  if (!resource) throw notFound()
  const fgaType = args.resourceType === 'space' ? 'space' : 'page' // subtree anchors are pages
  if (!(await check(fga, `user:${args.memberSub}`, 'view', { type: fgaType, id: args.resourceId }))) throw notFound()

  const [row] = await db.sql<{ id: string }[]>`
    INSERT INTO watches (tenant_id, member_sub, resource_type, resource_id)
    VALUES (${args.tenantId}, ${args.memberSub}, ${args.resourceType}, ${args.resourceId})
    ON CONFLICT (tenant_id, member_sub, resource_type, resource_id) DO NOTHING
    RETURNING id`
  if (row) return { id: row.id, resourceType: args.resourceType, resourceId: args.resourceId }
  const [existing] = await db.sql<{ id: string }[]>`
    SELECT id FROM watches WHERE tenant_id = ${args.tenantId} AND member_sub = ${args.memberSub}
      AND resource_type = ${args.resourceType} AND resource_id = ${args.resourceId}`
  return { id: existing!.id, resourceType: args.resourceType, resourceId: args.resourceId }
}

// Unsubscribe. Another member's watch id matches no row.
export async function deleteWatch(db: TenantDb, args: { id: string; memberSub: string }): Promise<boolean> {
  const r = await db.sql`DELETE FROM watches WHERE id = ${args.id} AND member_sub = ${args.memberSub}`
  return r.count > 0
}

// Initial state for the watch toggle.
export async function isWatching(
  db: TenantDb,
  args: { memberSub: string; resourceType: WatchResourceType; resourceId: string },
): Promise<{ watching: boolean; id: string | null }> {
  const [row] = await db.sql<{ id: string }[]>`
    SELECT id FROM watches WHERE member_sub = ${args.memberSub}
      AND resource_type = ${args.resourceType} AND resource_id = ${args.resourceId}`
  return { watching: !!row, id: row?.id ?? null }
}

// Auto-watch a page its member author creates or first publishes. Runs in the caller's transaction.
// Fires once per (member, page): `auto_watch_marks` records it, so unwatching sticks across later
// edits. Respects the member's `auto_watch` setting (default on). No FGA check: the caller just
// wrote the page, and a watch grants nothing because the read path re-checks `view`.
export async function autoWatchPage(
  tx: Sql,
  args: { tenantId: string; memberSub: string; pageId: string },
): Promise<boolean> {
  const [on] = await tx<{ auto_watch: boolean }[]>`
    SELECT COALESCE((SELECT auto_watch FROM members WHERE sub = ${args.memberSub}), true) AS auto_watch`
  if (!on?.auto_watch) return false
  const marked = await tx`
    INSERT INTO auto_watch_marks (tenant_id, member_sub, page_id)
    VALUES (${args.tenantId}, ${args.memberSub}, ${args.pageId})
    ON CONFLICT DO NOTHING`
  if (marked.count === 0) return false // already auto-watched once, so respect any later unwatch
  await tx`
    INSERT INTO watches (tenant_id, member_sub, resource_type, resource_id)
    VALUES (${args.tenantId}, ${args.memberSub}, 'page', ${args.pageId})
    ON CONFLICT (tenant_id, member_sub, resource_type, resource_id) DO NOTHING`
  return true
}

// Cleanup on resource deletion. Not required for correctness: the display gate drops orphaned
// watches and events anyway.
export async function sweepWatchesForResources(sql: Sql, resourceIds: string[]): Promise<void> {
  if (resourceIds.length === 0) return
  await sql`DELETE FROM watches WHERE resource_id = ANY(${resourceIds})`
}

// ── Emission (in-tx fan-out) ─────────────────────────────────────────────────

// Event types written by fanOutFeedEvent. `feed_events.event_type` is plain text and the digest
// renders it, so a new type fails to compile until `digest.ts` has a label for it. Mentions and
// `abuse.*` events are written elsewhere and never reach the digest, so they are not listed here.
export type FeedEventType =
  | 'page.published'
  | 'page.restored'
  | 'page.made_public'
  | 'page.made_non_public'
  | 'comment.created'
  | 'attachment.confirmed'

// Insert a feed event and fan out notifications to its watchers in one set-based statement, inside
// the caller's transaction. The actor is never notified of their own action. Capped at FANOUT_CAP
// with a logged warning. Unpublished pages (`publishedAt` null) emit nothing.
export async function fanOutFeedEvent(
  tx: Sql,
  args: {
    tenantId: string
    eventType: FeedEventType
    pageId: string | null
    spaceId: string | null
    actor: string // user:<sub> | guest:<id> | anon:<hash>
    publishedAt: Date | null
    // The share link a guest action came through, and the revision a publish/restore produced.
    // Opaque ids, read by the moderator review queue.
    shareLinkId?: string | null
    revisionId?: string | null
    log?: { warn: (o: object, msg: string) => void }
  },
): Promise<string | null> {
  if (args.publishedAt == null) return null // drafts must not reveal their existence
  const [ev] = await tx<{ id: string }[]>`
    INSERT INTO feed_events (tenant_id, event_type, page_id, space_id, actor, share_link_id, revision_id)
    VALUES (${args.tenantId}, ${args.eventType}, ${args.pageId}, ${args.spaceId}, ${args.actor}, ${args.shareLinkId ?? null}, ${args.revisionId ?? null})
    RETURNING id`
  const eventId = ev!.id
  // Guest and anonymous actors match no member row, so only member actors need excluding.
  const actorSub = args.actor.startsWith('user:') ? args.actor.slice(5) : null
  // Mute, the member's switch, event masks and subtree scope only narrow emission. Permissions are
  // enforced by the display gate. A watch's own mask wins, then the member default, and both empty = all.
  const inserted = await tx`
    WITH RECURSIVE ancestors AS (
      SELECT p.id, p.parent_id, 1 AS depth FROM pages p WHERE p.id = ${args.pageId}
      UNION ALL
      SELECT p.id, p.parent_id, a.depth + 1 FROM pages p JOIN ancestors a ON p.id = a.parent_id
      WHERE a.depth < ${SUBTREE_MAX_DEPTH}
    )
    INSERT INTO notifications (tenant_id, member_sub, event_id)
    SELECT DISTINCT ${args.tenantId}, w.member_sub, ${eventId}
    FROM watches w
    LEFT JOIN members m ON m.tenant_id = w.tenant_id AND m.sub = w.member_sub
    WHERE w.tenant_id = ${args.tenantId}
      AND ((w.resource_type = 'page'    AND w.resource_id = ${args.pageId})
        OR (w.resource_type = 'space'   AND w.resource_id = ${args.spaceId})
        OR (w.resource_type = 'subtree' AND ${args.pageId}::text IS NOT NULL AND w.resource_id IN (SELECT id FROM ancestors)))
      AND w.muted IS NOT TRUE
      AND COALESCE(m.notifications_enabled, true)
      AND (CASE WHEN cardinality(w.event_mask) > 0 THEN ${args.eventType} = ANY(w.event_mask)
                WHEN m.default_event_mask IS NOT NULL AND cardinality(m.default_event_mask) > 0 THEN ${args.eventType} = ANY(m.default_event_mask)
                ELSE true END)
      AND (${actorSub}::text IS NULL OR w.member_sub <> ${actorSub})
    LIMIT ${FANOUT_CAP}`
  if (inserted.count >= FANOUT_CAP) {
    const warn = args.log?.warn ?? ((o: object, m: string) => console.warn(m, o))
    warn({ eventId, eventType: args.eventType, cap: FANOUT_CAP }, 'notification fan-out hit the cap (truncated)')
  }
  return eventId
}

// Mention fan-out. Notification-only (listFeed excludes mentions) and includes drafts: recipients
// come from `mentionableViewers`, so they can already view the page. The member's switch and default
// event mask apply. Watch masks do not, since a mention is not a subscription.
export async function fanOutMention(
  tx: Sql,
  // Where the mention was written: a comment (the default, and how NULL reads) or the page body.
  args: { tenantId: string; pageId: string; spaceId: string | null; actor: string; recipientSubs: string[]; source?: 'comment' | 'body' },
): Promise<string | null> {
  const actorSub = args.actor.startsWith('user:') ? args.actor.slice(5) : null
  const recipients = args.recipientSubs.filter((s) => s !== actorSub)
  if (recipients.length === 0) return null
  const [ev] = await tx<{ id: string }[]>`
    INSERT INTO feed_events (tenant_id, event_type, page_id, space_id, actor, mention_source)
    VALUES (${args.tenantId}, 'mention', ${args.pageId}, ${args.spaceId}, ${args.actor}, ${args.source ?? 'comment'})
    RETURNING id`
  // Queue the email in the same transaction (outbox pattern), only for notification rows just
  // inserted and members with email_immediate on. The hold on next_attempt_at is the fold window:
  // mentions inside it are sent as one message.
  const holdS = readIntEnv('EMAIL_FOLD_WINDOW_S', process.env.EMAIL_FOLD_WINDOW_S, 30, { min: 0 })
  await tx`
    WITH ins AS (
      INSERT INTO notifications (tenant_id, member_sub, event_id)
      SELECT DISTINCT ${args.tenantId}, m.sub, ${ev!.id}
      FROM members m
      WHERE m.tenant_id = ${args.tenantId} AND m.sub = ANY(${recipients})
        AND COALESCE(m.notifications_enabled, true)
        AND (cardinality(m.default_event_mask) = 0 OR 'mention' = ANY(m.default_event_mask))
      RETURNING id, member_sub
    )
    INSERT INTO email_outbox (tenant_id, member_sub, class, notification_id, fold_key, next_attempt_at)
    SELECT ${args.tenantId}, ins.member_sub, 'mention', ins.id,
           ${args.tenantId} || ':' || ins.member_sub || ':page:' || ${args.pageId} || ':mention',
           now() + (${holdS} || ' seconds')::interval
    FROM ins
    JOIN members m ON m.tenant_id = ${args.tenantId} AND m.sub = ins.member_sub
    WHERE COALESCE(m.email_immediate, true)`
  return ev!.id
}

// ── Read path (live row + per-event FGA view) ────────────────────────────────

export interface FeedItem {
  id: string
  eventType: string
  pageId: string | null
  spaceId: string | null
  actor: string // opaque. The UI shows "Guest" for non-user actors
  // null for guests and unresolved actors, where the UI falls back to its own label.
  actorName?: string | null
  title: string | null
  createdAt: Date
  notificationId?: string
  read?: boolean
  patrolled?: boolean // whether a moderator has marked this event reviewed
  mentionSource?: 'comment' | 'body' // set on `mention` items only
}

export interface RawRow {
  id: string; event_type: string; page_id: string | null; space_id: string | null
  actor: string; created_at: Date; notification_id?: string; read_at?: Date | null; patrolled_at?: Date | null
  mention_source?: string | null // only the inbox query selects it
}

// Drop events whose resource no longer exists or that the caller cannot view. View is checked on
// the most specific resource: the page when set (space viewers must not see a private page's
// activity), else the space. Titles come from the live rows.
export async function gateEvents(db: TenantDb, fga: OpenFgaClient, subject: string, rows: RawRow[]): Promise<FeedItem[]> {
  const pageIds = [...new Set(rows.filter((r) => r.page_id).map((r) => r.page_id!))]
  const spaceIds = [...new Set(rows.filter((r) => !r.page_id && r.space_id).map((r) => r.space_id!))]

  const pageTitles = new Map<string, string>()
  if (pageIds.length) {
    const prows = await db.sql<{ id: string; title: string }[]>`SELECT id, title FROM pages WHERE id = ANY(${pageIds})`
    for (const p of prows) pageTitles.set(p.id, p.title)
  }
  const spaceTitles = new Map<string, string>()
  if (spaceIds.length) {
    const srows = await db.sql<{ id: string; name: string }[]>`SELECT id, name FROM spaces WHERE id = ANY(${spaceIds})`
    for (const s of srows) spaceTitles.set(s.id, s.name)
  }
  const viewablePages = pageIds.length ? new Set(await filterAuthorized(fga, subject, 'view', [...pageTitles.keys()])) : new Set<string>()
  const viewableSpaces = new Set<string>()
  for (const sid of spaceTitles.keys()) {
    if (await check(fga, subject, 'view', { type: 'space', id: sid })) viewableSpaces.add(sid)
  }

  const out: FeedItem[] = []
  for (const r of rows) {
    if (r.page_id) {
      if (!pageTitles.has(r.page_id) || !viewablePages.has(r.page_id)) continue
      out.push(toItem(r, pageTitles.get(r.page_id)!))
    } else if (r.space_id) {
      if (!spaceTitles.has(r.space_id) || !viewableSpaces.has(r.space_id)) continue
      out.push(toItem(r, spaceTitles.get(r.space_id)!))
    } // an event with neither id cannot be checked, so it is dropped
  }
  // Resolve actor names only for events that passed the gate. Guest and anonymous actors stay null.
  const actorSub = (a: string): string | null => (a.startsWith('user:') ? a.slice(5) : a.startsWith('guest:') || a.startsWith('anon:') ? null : a)
  const actorIds = await resolveAuthorIdentities(db, out.map((i) => actorSub(i.actor)).filter((s): s is string => s != null))
  for (const item of out) {
    const s = actorSub(item.actor)
    item.actorName = s ? authorFields(actorIds, s).name : null
  }
  return out
}
function toItem(r: RawRow, title: string): FeedItem {
  const item: FeedItem = { id: r.id, eventType: r.event_type, pageId: r.page_id, spaceId: r.space_id, actor: r.actor, title, createdAt: r.created_at }
  if (r.notification_id !== undefined) { item.notificationId = r.notification_id; item.read = r.read_at != null }
  if (r.patrolled_at !== undefined) item.patrolled = r.patrolled_at != null
  // Lets the bell word body and comment mentions differently. NULL reads as a comment.
  if (r.event_type === 'mention') item.mentionSource = r.mention_source === 'body' ? 'body' : 'comment'
  return item
}

// Resolve a feed event for a patrol action through the same gateEvents as the feed, before any
// capability check. A space manager without `view` on a private page's event gets 404 (never 403),
// so the event's existence is not revealed. Returns null for 404.
async function gatePatrolTarget(
  db: TenantDb,
  fga: OpenFgaClient,
  subject: string,
  feedEventId: string,
): Promise<{ type: 'page' | 'space'; id: string } | null> {
  const rows = await db.sql<RawRow[]>`
    SELECT id, event_type, page_id, space_id, actor, created_at FROM feed_events WHERE id = ${feedEventId}`
  if (!rows.length) return null
  const [item] = await gateEvents(db, fga, subject, rows)
  if (!item) return null
  return item.pageId ? { type: 'page', id: item.pageId } : item.spaceId ? { type: 'space', id: item.spaceId } : null
}

// A page event needs `moderate` or `manage` (neither implies the other at page level). A space
// event needs `moderate`, which already includes space managers.
async function canPatrol(fga: OpenFgaClient, subject: string, ref: { type: 'page' | 'space'; id: string }): Promise<boolean> {
  if (ref.type === 'space') return check(fga, subject, 'moderate', ref)
  const [moderate, manage] = await Promise.all([
    check(fga, subject, 'moderate', ref),
    check(fga, subject, 'manage', ref),
  ])
  return moderate || manage
}

// Mark a feed event as reviewed. Checks view (404) before capability (403). Idempotent.
export async function markPatrolled(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; subject: string; memberSub: string; feedEventId: string },
): Promise<void> {
  const ref = await gatePatrolTarget(db, fga, args.subject, args.feedEventId)
  if (!ref) throw Object.assign(new Error('not found'), { statusCode: 404 })
  if (!(await canPatrol(fga, args.subject, ref))) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  await db.sql`
    INSERT INTO patrolled_events (tenant_id, feed_event_id, patrolled_by)
    VALUES (${args.tenantId}, ${args.feedEventId}, ${args.memberSub})
    ON CONFLICT (tenant_id, feed_event_id) DO UPDATE SET patrolled_by = ${args.memberSub}, patrolled_at = now()`
}

// Remove a review mark. Same checks as markPatrolled.
export async function unmarkPatrolled(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; subject: string; feedEventId: string },
): Promise<void> {
  const ref = await gatePatrolTarget(db, fga, args.subject, args.feedEventId)
  if (!ref) throw Object.assign(new Error('not found'), { statusCode: 404 })
  if (!(await canPatrol(fga, args.subject, ref))) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  await db.sql`DELETE FROM patrolled_events WHERE tenant_id = ${args.tenantId} AND feed_event_id = ${args.feedEventId}`
}

// Cross-space activity feed. Over-fetches to absorb events dropped by the gate.
export async function listFeed(
  db: TenantDb,
  fga: OpenFgaClient,
  // `unpatrolledOnly` keeps only events without a review mark.
  args: { subject: string; spaceId?: string | null; before?: string | null; limit?: number; unpatrolledOnly?: boolean },
): Promise<FeedItem[]> {
  const limit = Math.min(args.limit ?? 30, 100)
  const overfetch = limit * 4
  const unpatrolled = args.unpatrolledOnly === true
  // Keyset on (created_at, id): uuid order alone is not chronological. The cursor is the last
  // item's id, and an unknown id means the first page.
  const before = args.before || null
  const [cur] = before ? await db.sql<{ at: string }[]>`SELECT extract(epoch from created_at)::text AS at FROM feed_events WHERE id = ${before}` : []
  // Kept as an epoch numeric: a JS Date drops the microseconds Postgres stores, and a truncated
  // cursor would skip rows between the truncated and the real timestamp.
  const curAt = cur?.at ?? null
  const rows = args.spaceId
    ? await db.sql<RawRow[]>`
        SELECT fe.id, fe.event_type, fe.page_id, fe.space_id, fe.actor, fe.created_at, pe.patrolled_at
        FROM feed_events fe LEFT JOIN patrolled_events pe ON pe.feed_event_id = fe.id
        WHERE fe.space_id = ${args.spaceId}
          AND (${curAt}::numeric IS NULL OR (fe.created_at, fe.id) < (to_timestamp(${curAt}::numeric), ${before}))
          AND (${unpatrolled}::bool IS NOT TRUE OR pe.patrolled_at IS NULL)
          AND fe.event_type <> 'mention'
        ORDER BY fe.created_at DESC, fe.id DESC LIMIT ${overfetch}`
    : await db.sql<RawRow[]>`
        SELECT fe.id, fe.event_type, fe.page_id, fe.space_id, fe.actor, fe.created_at, pe.patrolled_at
        FROM feed_events fe LEFT JOIN patrolled_events pe ON pe.feed_event_id = fe.id
        WHERE (${curAt}::numeric IS NULL OR (fe.created_at, fe.id) < (to_timestamp(${curAt}::numeric), ${before}))
          AND (${unpatrolled}::bool IS NOT TRUE OR pe.patrolled_at IS NULL)
          AND fe.event_type <> 'mention'
        ORDER BY fe.created_at DESC, fe.id DESC LIMIT ${overfetch}`
  // Mentions are personal and appear only in listNotifications.
  const gated = await gateEvents(db, fga, args.subject, rows)
  // Review state is moderation metadata: include it only for spaces the caller moderates. The
  // unreviewed filter is restricted the same way, since what it omits would reveal the same state.
  const spaceIds = [...new Set(gated.map((i) => i.spaceId).filter((x): x is string => !!x))]
  const moderated = spaceIds.length ? await filterAuthorized(fga, args.subject, 'moderate', spaceIds, undefined, 'space') : new Set<string>()
  const out: FeedItem[] = []
  for (const item of gated) {
    const canSeePatrol = item.spaceId != null && moderated.has(item.spaceId)
    if (unpatrolled && !canSeePatrol) continue
    if (!canSeePatrol) delete item.patrolled
    out.push(item)
  }
  return out.slice(0, limit)
}

// ── Abuse flags for the patrol queue ──────────────

// Abuse event types. The type is the whole reason: rows carry no draft content, matched word or
// ratio, only that this actor was refused here.
export const ABUSE_EVENT_TYPES = [
  'abuse.publish_rejected_mass_delete',
  'abuse.publish_rejected_banned',
  'abuse.rate_capped_publish',
  'abuse.rate_capped_create',
] as const;
export type AbuseEventType = (typeof ABUSE_EVENT_TYPES)[number]

// One flag per (actor, target, type) per window, so a guest hammering a capped endpoint cannot
// flood the feed with one row per refusal.
const ABUSE_FLAG_WINDOW_S = readIntEnv('ABUSE_FLAG_WINDOW_S', process.env.ABUSE_FLAG_WINDOW_S, 600, { min: 0 })

// Record an abuse flag. Not via fanOutFeedEvent: that skips unpublished pages, which would lose
// first-publish rejections, and abuse events must not notify watchers. Writes outside any
// transaction and never changes the 422/429 the caller returns.
export async function recordAbuseFlag(
  valkey: IORedis | null,
  db: TenantDb,
  // `spaceId` may be a thunk so throttled calls skip the lookup.
  args: {
    tenantId: string
    eventType: AbuseEventType
    pageId: string | null
    spaceId: string | null | (() => Promise<string | null>)
    actor: string
    // Second throttle key per share link: a guest can get a new pseudonym by re-exchanging the token.
    linkId?: string | null
    // Refusals happen before the action's own authz check, so without this a token for one space
    // could add rows to another space's moderation queue.
    authorize: () => Promise<boolean>
    log?: { warn: (o: object, msg: string) => void }
  },
): Promise<boolean> {
  try {
    if (valkey) {
      const target = args.pageId ?? (typeof args.spaceId === 'string' ? args.spaceId : '-')
      const key = `abuseflag:${args.tenantId}:${args.actor}:${target}:${args.eventType}`
      const first = await valkey.set(key, '1', 'EX', ABUSE_FLAG_WINDOW_S, 'NX')
      if (first !== 'OK') return false // already flagged in this window
      if (args.linkId) {
        const linkKey = `abuseflag:${args.tenantId}:link:${args.linkId}:${target}:${args.eventType}`
        const firstForLink = await valkey.set(linkKey, '1', 'EX', ABUSE_FLAG_WINDOW_S, 'NX')
        if (firstForLink !== 'OK') return false
      }
    }
    if (!(await args.authorize())) return false
    const spaceId = typeof args.spaceId === 'function' ? await args.spaceId() : args.spaceId
    await db.sql`
      INSERT INTO feed_events (tenant_id, event_type, page_id, space_id, actor, share_link_id)
      VALUES (${args.tenantId}, ${args.eventType}, ${args.pageId}, ${spaceId}, ${args.actor}, ${args.linkId ?? null})`
    return true
  } catch (e) {
    // Best effort, but logged: a queue that is empty because inserts fail would look like no abuse.
    captureError(e, { worker: 'abuse-flag', tenantId: args.tenantId })
    const warn = args.log?.warn ?? ((o: object, m: string) => console.warn(m, o))
    warn({ eventType: args.eventType, err: String(e) }, 'abuse flag insert failed (patrol queue may be missing rows)')
    return false
  }
}

// The patrol queue for one space: abuse refusals and guest/anonymous activity. The route checks
// `space#moderate` first, and gateEvents still checks view per event.
export async function listPatrol(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { subject: string; spaceId: string; before?: string | null; limit?: number; unpatrolledOnly?: boolean },
): Promise<FeedItem[]> {
  const limit = Math.min(args.limit ?? 30, 100)
  const unpatrolled = args.unpatrolledOnly === true
  const before = args.before || null
  const [cur] = before ? await db.sql<{ at: string }[]>`SELECT extract(epoch from created_at)::text AS at FROM feed_events WHERE id = ${before}` : []
  // Epoch numeric keeps microseconds (see listFeed).
  const curAt = cur?.at ?? null
  const rows = await db.sql<RawRow[]>`
    SELECT fe.id, fe.event_type, fe.page_id, fe.space_id, fe.actor, fe.created_at, pe.patrolled_at
    FROM feed_events fe LEFT JOIN patrolled_events pe ON pe.feed_event_id = fe.id
    WHERE fe.space_id = ${args.spaceId}
      AND (fe.event_type LIKE 'abuse.%' OR fe.actor LIKE 'guest:%' OR fe.actor LIKE 'anon:%')
      AND (${curAt}::numeric IS NULL OR (fe.created_at, fe.id) < (to_timestamp(${curAt}::numeric), ${before}))
      AND (${unpatrolled}::bool IS NOT TRUE OR pe.patrolled_at IS NULL)
      AND fe.event_type <> 'mention'
    ORDER BY fe.created_at DESC, fe.id DESC LIMIT ${limit * 4}`
  return (await gateEvents(db, fga, args.subject, rows)).slice(0, limit)
}

// The member's inbox. Still gated at display, so a notification disappears once access is revoked.
export async function listNotifications(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { memberSub: string; before?: string | null; limit?: number },
): Promise<FeedItem[]> {
  const limit = Math.min(args.limit ?? 30, 100)
  // Keyset on (n.created_at, n.id), as in listFeed.
  const before = args.before || null
  const [cur] = before
    ? await db.sql<{ at: string }[]>`SELECT extract(epoch from created_at)::text AS at FROM notifications WHERE id = ${before} AND member_sub = ${args.memberSub}`
    : []
  // Epoch numeric keeps microseconds (see listFeed).
  const curAt = cur?.at ?? null
  const rows = await db.sql<RawRow[]>`
    SELECT n.id AS notification_id, n.read_at, e.id, e.event_type, e.page_id, e.space_id, e.actor, e.created_at, e.mention_source
    FROM notifications n JOIN feed_events e ON e.id = n.event_id
    WHERE n.member_sub = ${args.memberSub}
      AND (${curAt}::numeric IS NULL OR (n.created_at, n.id) < (to_timestamp(${curAt}::numeric), ${before}))
    ORDER BY n.created_at DESC, n.id DESC LIMIT ${limit * 4}`
  return (await gateEvents(db, fga, `user:${args.memberSub}`, rows)).slice(0, limit)
}

// The member's watch list. Titles come from the live rows. A watch on something the member can no
// longer view has a null title but can still be removed.
export interface ResolvedWatch { id: string; resourceType: WatchResourceType; resourceId: string; eventMask: string[]; muted: boolean; title: string | null }
// Bounded because each listed watch also costs a title lookup.
export const WATCHES_PAGE_LIMIT = 200

export async function listWatchesResolved(db: TenantDb, fga: OpenFgaClient, args: { memberSub: string }): Promise<ResolvedWatch[]> {
  const rows = await db.sql<{ id: string; resource_type: WatchResourceType; resource_id: string; event_mask: string[]; muted: boolean }[]>`
    SELECT id, resource_type, resource_id, event_mask, muted FROM watches
    WHERE member_sub = ${args.memberSub} ORDER BY created_at DESC, id DESC LIMIT ${WATCHES_PAGE_LIMIT}`
  const pageIds = [...new Set(rows.filter((r) => r.resource_type !== 'space').map((r) => r.resource_id))]
  const spaceIds = [...new Set(rows.filter((r) => r.resource_type === 'space').map((r) => r.resource_id))]
  const pageTitles = new Map<string, string>()
  if (pageIds.length) for (const p of await db.sql<{ id: string; title: string }[]>`SELECT id, title FROM pages WHERE id = ANY(${pageIds})`) pageTitles.set(p.id, p.title)
  const spaceTitles = new Map<string, string>()
  if (spaceIds.length) for (const s of await db.sql<{ id: string; name: string }[]>`SELECT id, name FROM spaces WHERE id = ANY(${spaceIds})`) spaceTitles.set(s.id, s.name)
  const subject = `user:${args.memberSub}`
  const viewablePages = pageIds.length ? new Set(await filterAuthorized(fga, subject, 'view', [...pageTitles.keys()])) : new Set<string>()
  const viewableSpaces = new Set<string>()
  for (const sid of spaceTitles.keys()) if (await check(fga, subject, 'view', { type: 'space', id: sid })) viewableSpaces.add(sid)
  return rows.map((r) => ({
    id: r.id,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    eventMask: r.event_mask,
    muted: r.muted,
    title: r.resource_type === 'space'
      ? (viewableSpaces.has(r.resource_id) ? spaceTitles.get(r.resource_id) ?? null : null)
      : (viewablePages.has(r.resource_id) ? pageTitles.get(r.resource_id) ?? null : null),
  }))
}

// Mark all read. Also clears unread rows hidden by the gate after a revocation.
export async function markAllNotificationsRead(db: TenantDb, args: { memberSub: string }): Promise<number> {
  const r = await db.sql`UPDATE notifications SET read_at = now() WHERE member_sub = ${args.memberSub} AND read_at IS NULL`
  return r.count
}

// After view is revoked, delete watches whose owner can no longer view the resource, or they
// keep inflating the unread badge. Watchers with view through another path keep their watch. The
// display gate is the authz control, so a partial sweep cannot leak.
const SWEEP_CAP = 500
export async function sweepUnviewableWatches(
  db: TenantDb,
  fga: OpenFgaClient,
  resourceIds: string[],
  log?: { warn: (o: object, msg: string) => void },
): Promise<number> {
  if (resourceIds.length === 0) return 0
  const rows = await db.sql<{ id: string; member_sub: string; resource_type: WatchResourceType; resource_id: string }[]>`
    SELECT id, member_sub, resource_type, resource_id FROM watches
    WHERE resource_id = ANY(${resourceIds}) LIMIT ${SWEEP_CAP + 1}`
  if (rows.length > SWEEP_CAP) {
    const warn = log?.warn ?? ((o: object, m: string) => console.warn(m, o))
    warn({ resourceIds: resourceIds.length, cap: SWEEP_CAP }, 'watch sweep hit the cap; remainder left to the display gate')
  }
  const lost: string[] = []
  for (const w of rows.slice(0, SWEEP_CAP)) {
    const fgaType = w.resource_type === 'space' ? 'space' : 'page' // subtree anchors are pages
    if (!(await check(fga, `user:${w.member_sub}`, 'view', { type: fgaType, id: w.resource_id }))) lost.push(w.id)
  }
  if (lost.length) await db.sql`DELETE FROM watches WHERE id = ANY(${lost})`
  return lost.length
}

// Matches `NotificationBell`, which shows `99+` above this. Counting further would scan rows nobody
// sees. Change both together.
export const UNREAD_BADGE_CAP = 99

// Ungated unread count: a bare number reveals no resource. It may briefly exceed the gated list
// after a revocation.
export async function unreadCount(db: TenantDb, args: { memberSub: string }): Promise<number> {
  // The cap sits in a derived table so the aggregate counts only the capped rows. Keep the SQL bound
  // keyword out of this comment: the unbounded-list-ledger test would read it as the bound.
  const [row] = await db.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM (
      SELECT 1 FROM notifications
       WHERE member_sub = ${args.memberSub} AND read_at IS NULL
       LIMIT ${UNREAD_BADGE_CAP + 1}
    ) capped`
  return row?.n ?? 0
}

// Returns false (404) for another member's or a nonexistent id.
export async function markNotificationRead(db: TenantDb, args: { id: string; memberSub: string }): Promise<boolean> {
  const r = await db.sql`
    UPDATE notifications SET read_at = now() WHERE id = ${args.id} AND member_sub = ${args.memberSub} AND read_at IS NULL`
  return r.count > 0
}

// ── Fastify plugin (member-only) ─────────────────────────────────────────────
export async function notificationsPlugin(app: FastifyInstance) {
  const subjectOf = (sub: string) => `user:${sub}`

  app.get<{ Querystring: { resourceType?: WatchResourceType; resourceId?: string } }>('/watches', async (req) => {
    // With a resource → the toggle's state. Without → the member's watch list.
    if (req.query.resourceType && req.query.resourceId) {
      return isWatching(req.db, { memberSub: req.user.sub, resourceType: req.query.resourceType, resourceId: req.query.resourceId })
    }
    return listWatchesResolved(req.db, app.fga, { memberSub: req.user.sub })
  })

  // Per-watch mute and event mask. Another member's watch id matches no row (404).
  app.patch<{ Params: { id: string }; Body: { muted?: boolean; eventMask?: string[] } }>('/watches/:id', async (req, reply) => {
    const muted = typeof req.body?.muted === 'boolean' ? req.body.muted : null
    const mask = Array.isArray(req.body?.eventMask) ? req.body.eventMask.map(String).slice(0, 32) : null
    const r = await req.db.sql`
      UPDATE watches SET
        muted = COALESCE(${muted}, muted),
        event_mask = COALESCE(${mask}::text[], event_mask)
      WHERE id = ${req.params.id} AND member_sub = ${req.user.sub}`
    if (r.count === 0) return problem(reply, 404, 'not_found', 'not found')
    return reply.code(204).send()
  })

  app.post<{ Body: { resourceType: WatchResourceType; resourceId: string } }>('/watches', async (req, reply) => {
    const w = await createWatch(req.db, app.fga, {
      tenantId: req.tenant.id, memberSub: req.user.sub,
      resourceType: req.body?.resourceType, resourceId: String(req.body?.resourceId ?? ''),
    })
    return reply.code(201).send(w)
  })

  app.delete<{ Params: { id: string } }>('/watches/:id', async (req, reply) => {
    const removed = await deleteWatch(req.db, { id: req.params.id, memberSub: req.user.sub })
    if (!removed) return problem(reply, 404, 'not_found', 'not found')
    return reply.code(204).send()
  })

  // The event lists return `{ items, nextCursor }`. The cursor is the last item's id, sealed to the
  // tenant and endpoint. It is set only for a full page, and a short page ends the list.
  const eventPage = (items: FeedItem[], limit: number, tenantId: string, scope: string, idOf: (i: FeedItem) => string) => {
    const last = items[items.length - 1]
    return { items, nextCursor: last && items.length >= limit ? sealCursor(idOf(last), tenantId, scope) : null }
  }
  const pageLimit = (raw: string | undefined) => Math.min(100, Math.max(1, limitParam(raw) ?? 30))

  app.get<{ Querystring: { spaceId?: string; limit?: string; cursor?: string; unpatrolled?: string } }>('/feed', async (req) => {
    const limit = pageLimit(req.query.limit)
    const before = openCursor(req.query.cursor, req.tenant.id, 'feed') ?? null
    const items = await listFeed(req.db, app.fga, { subject: subjectOf(req.user.sub), spaceId: req.query.spaceId ?? null, before, limit, unpatrolledOnly: req.query.unpatrolled === 'true' })
    return eventPage(items, limit, req.tenant.id, 'feed', (i) => i.id)
  })

  // The space patrol queue. Shows a subset of what /feed shows the same caller.
  app.get<{ Params: { spaceId: string }; Querystring: { limit?: string; cursor?: string; unpatrolled?: string } }>(
    '/spaces/:spaceId/patrol', async (req, reply) => {
      // Gated on `moderate`, like canPatrol, so moderators who are not managers can open the queue.
      if (!(await check(app.fga, subjectOf(req.user.sub), 'moderate', { type: 'space', id: req.params.spaceId }))) {
        return problem(reply, 403, 'moderate_required', 'forbidden')
      }
      const limit = pageLimit(req.query.limit)
      const scope = `patrol:${req.params.spaceId}`
      const items = await listPatrol(req.db, app.fga, {
        subject: subjectOf(req.user.sub),
        spaceId: req.params.spaceId,
        before: openCursor(req.query.cursor, req.tenant.id, scope) ?? null,
        limit,
        unpatrolledOnly: req.query.unpatrolled === 'true',
      })
      return eventPage(items, limit, req.tenant.id, scope, (i) => i.id)
    })

  // Mark or unmark a feed event as reviewed. Member-only, so guests get 401.
  app.post<{ Params: { eventId: string } }>('/feed/:eventId/patrol', async (req, reply) => {
    try {
      await markPatrolled(req.db, app.fga, { tenantId: req.tenant.id, subject: subjectOf(req.user.sub), memberSub: req.user.sub, feedEventId: req.params.eventId })
      return reply.code(204).send()
    } catch (e) {
      const sc = (e as { statusCode?: number }).statusCode
      if (sc === 404 || sc === 403) return problem(reply, sc, sc === 404 ? 'not_found' : 'moderate_required', sc === 404 ? 'not found' : 'forbidden')
      throw e
    }
  })
  app.delete<{ Params: { eventId: string } }>('/feed/:eventId/patrol', async (req, reply) => {
    try {
      await unmarkPatrolled(req.db, app.fga, { tenantId: req.tenant.id, subject: subjectOf(req.user.sub), feedEventId: req.params.eventId })
      return reply.code(204).send()
    } catch (e) {
      const sc = (e as { statusCode?: number }).statusCode
      if (sc === 404 || sc === 403) return problem(reply, sc, sc === 404 ? 'not_found' : 'moderate_required', sc === 404 ? 'not found' : 'forbidden')
      throw e
    }
  })

  app.get<{ Querystring: { limit?: string; cursor?: string } }>('/notifications', async (req) => {
    const limit = pageLimit(req.query.limit)
    const before = openCursor(req.query.cursor, req.tenant.id, 'notifications') ?? null
    const items = await listNotifications(req.db, app.fga, { memberSub: req.user.sub, before, limit })
    // The cursor is the notification row's id (the event's id is a different value).
    return eventPage(items, limit, req.tenant.id, 'notifications', (i) => i.notificationId ?? i.id)
  })

  app.get('/notifications/unread-count', async (req) => ({ count: await unreadCount(req.db, { memberSub: req.user.sub }) }))

  app.post<{ Params: { id: string } }>('/notifications/:id/read', async (req, reply) => {
    const ok = await markNotificationRead(req.db, { id: req.params.id, memberSub: req.user.sub })
    if (!ok) return problem(reply, 404, 'not_found', 'not found')
    return reply.code(204).send()
  })

  app.post('/notifications/read-all', async (req) => ({ marked: await markAllNotificationsRead(req.db, { memberSub: req.user.sub }) }))
}
