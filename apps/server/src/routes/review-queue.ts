import type { FastifyInstance } from 'fastify'
import type { OpenFgaClient } from '@openfga/sdk'
import { check, filterAuthorized } from '@wikistead/authz'
import type { TenantDb } from '../db/index.js'
import { gateEvents, type FeedItem, type RawRow } from './notifications.js'
import { problem, problemFromLegacy } from '../problem.js'
import { openCursor, sealCursor, limitParam } from '../pagination-cursor.js'

// The moderator review queue: everything a moderator can act on, shown from the header (with a
// count) and from each space's Moderation tab. It only narrows the activity feed and grants nothing:
// the caller's spaces are reduced to the ones they moderate (a named space they do not moderate is
// 403), only patrol events are read, and every row passes the feed's display gate (gateEvents), so
// a private page the moderator cannot open is never shown or counted. Actions use the existing
// endpoints, each with its own authorization.

/** The kinds a moderator filters by, mapped to event types only here. */
export type ReviewType = 'refused' | 'rate_limited' | 'anonymous'
export type ReviewStatus = 'pending' | 'reviewed' | 'all'

const REFUSED_TYPES = ['abuse.publish_rejected_mass_delete', 'abuse.publish_rejected_banned']
const RATE_TYPES = ['abuse.rate_capped_publish', 'abuse.rate_capped_create']

// Bounded space walk, sorted by id so the cut-off is stable.
export const REVIEW_SPACE_SCAN_CAP = 1000
// The badge stops counting where it stops displaying, like the notification bell.
export const REVIEW_BADGE_CAP = 99

export interface ReviewShareLink {
  id: string
  capability: string
  expiresAt: Date | null
  revoked: boolean
  // Whether this caller may revoke the link (same predicate as DELETE /share-links/:id).
  // Display only, and the route re-checks.
  canRevoke: boolean
}

export interface ReviewItem extends FeedItem {
  reviewType: ReviewType
  reviewedAt: Date | null
  shareLink: ReviewShareLink | null
  // The revision a publish produced and the one before it, for a short diff. Null when the event
  // produced none or predates the column.
  revisionId: string | null
  previousRevisionId: string | null
}

export function reviewTypeOf(eventType: string): ReviewType {
  if (REFUSED_TYPES.includes(eventType)) return 'refused'
  if (RATE_TYPES.includes(eventType)) return 'rate_limited'
  return 'anonymous'
}

/**
 * The spaces this caller moderates, with names. With `spaceId`, returns null when the caller does
 * not moderate that space (the route turns that into 403).
 */
export async function moderatedSpaces(
  db: TenantDb,
  fga: OpenFgaClient,
  subject: string,
  spaceId?: string | null,
): Promise<{ id: string; name: string }[] | null> {
  if (spaceId) {
    if (!(await check(fga, subject, 'moderate', { type: 'space', id: spaceId }))) return null
    const rows = await db.sql<{ id: string; name: string }[]>`SELECT id, name FROM spaces WHERE id = ${spaceId}`
    return rows.length ? rows : null
  }
  const rows = await db.sql<{ id: string; name: string }[]>`
    SELECT id, name FROM spaces ORDER BY id LIMIT ${REVIEW_SPACE_SCAN_CAP}`
  if (!rows.length) return []
  const allowed = await filterAuthorized(fga, subject, 'moderate', rows.map((r) => r.id), undefined, 'space')
  return rows.filter((r) => allowed.has(r.id)).sort((a, b) => a.name.localeCompare(b.name))
}

interface QueueRow extends RawRow { share_link_id: string | null; revision_id: string | null }

async function readSupply(
  db: TenantDb,
  args: { spaceIds: string[]; type?: ReviewType | null; status: ReviewStatus; before?: string | null; fetch: number },
): Promise<QueueRow[]> {
  if (!args.spaceIds.length) return []
  const type = args.type ?? null
  const before = args.before || null
  // Keyset cursor over the ORDER BY tuple. created_at is an epoch NUMERIC because a JS Date drops
  // Postgres microseconds and the walk would skip rows.
  const [cur] = before ? await db.sql<{ at: string }[]>`SELECT extract(epoch from created_at)::text AS at FROM feed_events WHERE id = ${before}` : []
  const curAt = cur?.at ?? null
  return db.sql<QueueRow[]>`
    SELECT fe.id, fe.event_type, fe.page_id, fe.space_id, fe.actor, fe.created_at, fe.share_link_id, fe.revision_id, pe.patrolled_at
    FROM feed_events fe LEFT JOIN patrolled_events pe ON pe.feed_event_id = fe.id
    WHERE fe.space_id = ANY(${args.spaceIds})
      AND (fe.event_type LIKE 'abuse.%' OR fe.actor LIKE 'guest:%' OR fe.actor LIKE 'anon:%')
      AND fe.event_type <> 'mention'
      AND (${type}::text IS NULL
        OR (${type}::text = 'refused' AND fe.event_type = ANY(${REFUSED_TYPES}))
        OR (${type}::text = 'rate_limited' AND fe.event_type = ANY(${RATE_TYPES}))
        OR (${type}::text = 'anonymous' AND fe.event_type NOT LIKE 'abuse.%'))
      AND (${args.status} = 'all'
        OR (${args.status} = 'pending' AND pe.patrolled_at IS NULL)
        OR (${args.status} = 'reviewed' AND pe.patrolled_at IS NOT NULL))
      AND (${curAt}::numeric IS NULL OR (fe.created_at, fe.id) < (to_timestamp(${curAt}::numeric), ${before}))
    ORDER BY fe.created_at DESC, fe.id DESC LIMIT ${args.fetch}`
}

/** The queue itself. Returns null when a named space is not moderated by the caller (→ 403). */
export async function listReviewQueue(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { subject: string; userId: string; spaceId?: string | null; type?: ReviewType | null; status?: ReviewStatus; before?: string | null; limit?: number },
): Promise<ReviewItem[] | null> {
  const spaces = await moderatedSpaces(db, fga, args.subject, args.spaceId)
  if (spaces === null) return null
  const limit = Math.min(args.limit ?? 30, 100)
  const rows = await readSupply(db, {
    spaceIds: spaces.map((s) => s.id), type: args.type ?? null, status: args.status ?? 'pending', before: args.before ?? null, fetch: limit * 4,
  })
  const gated = (await gateEvents(db, fga, args.subject, rows)).slice(0, limit)
  if (!gated.length) return []
  const byId = new Map(rows.map((r) => [r.id, r]))

  // RLS keeps cross-tenant ids invisible, and `canRevoke` uses the same check as the revoke route.
  // Only links on rows that passed the gate are read.
  const linkIds = [...new Set(gated.map((i) => byId.get(i.id)!.share_link_id ?? (i.actor.startsWith('guest:') ? i.actor.slice(6) : null)).filter((x): x is string => !!x))]
  const links = new Map<string, ReviewShareLink>()
  if (linkIds.length) {
    const lrows = await db.sql<{ id: string; resource_type: string; resource_id: string; capability: string; expires_at: Date | null; revoked_at: Date | null }[]>`
      SELECT id, resource_type, resource_id, capability, expires_at, revoked_at FROM share_links WHERE id = ANY(${linkIds})`
    for (const l of lrows) {
      const resource = { type: l.resource_type as 'page' | 'space', id: l.resource_id }
      const canRevoke = l.revoked_at == null && (
        (await check(fga, `user:${args.userId}`, 'share', resource))
        || (resource.type === 'space' && (await check(fga, `user:${args.userId}`, 'manage', resource))))
      links.set(l.id, { id: l.id, capability: l.capability, expiresAt: l.expires_at, revoked: l.revoked_at != null, canRevoke })
    }
  }

  // The previous revision of each event's revision. The client fetches both through the
  // revision-content route, which applies its own view and retention checks.
  const revIds = [...new Set(gated.map((i) => byId.get(i.id)!.revision_id).filter((x): x is string => !!x))]
  const prev = new Map<string, string | null>()
  if (revIds.length) {
    const prows = await db.sql<{ id: string; prev_id: string | null }[]>`
      SELECT r.id, (
        SELECT r2.id FROM revisions r2
        -- column against column in SQL: no driver-rounded timestamp takes part
        WHERE r2.page_id = r.page_id AND (r2.created_at < r.created_at OR (r2.created_at = r.created_at AND r2.id < r.id))
        ORDER BY r2.created_at DESC, r2.id DESC LIMIT 1
      ) AS prev_id
      FROM revisions r WHERE r.id = ANY(${revIds})`
    for (const p of prows) prev.set(p.id, p.prev_id)
  }

  return gated.map((item) => {
    const raw = byId.get(item.id)!
    const linkId = raw.share_link_id ?? (item.actor.startsWith('guest:') ? item.actor.slice(6) : null)
    const revisionId = raw.revision_id && prev.has(raw.revision_id) ? raw.revision_id : null
    return {
      ...item,
      reviewType: reviewTypeOf(item.eventType),
      reviewedAt: raw.patrolled_at ?? null,
      shareLink: linkId ? links.get(linkId) ?? null : null,
      revisionId,
      previousRevisionId: revisionId ? prev.get(revisionId) ?? null : null,
    }
  })
}

/**
 * The header badge: pending items this caller can act on, plus the spaces they moderate. Counted
 * after the display gate so the number cannot reveal events on private pages the caller cannot open.
 */
export async function reviewQueueCount(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { subject: string },
): Promise<{ count: number; spaces: { id: string; name: string }[] }> {
  const spaces = (await moderatedSpaces(db, fga, args.subject)) ?? []
  if (!spaces.length) return { count: 0, spaces }
  const rows = await readSupply(db, { spaceIds: spaces.map((s) => s.id), status: 'pending', fetch: (REVIEW_BADGE_CAP + 1) * 4 })
  const gated = await gateEvents(db, fga, args.subject, rows)
  return { count: Math.min(gated.length, REVIEW_BADGE_CAP + 1), spaces }
}

const TYPES: ReviewType[] = ['refused', 'rate_limited', 'anonymous']
const STATUSES: ReviewStatus[] = ['pending', 'reviewed', 'all']

// Member-only: no `config: { guest }`, so share-link tokens are rejected.
export async function reviewQueuePlugin(app: FastifyInstance) {
  app.get<{ Querystring: { spaceId?: string; type?: string; status?: string; limit?: string; cursor?: string } }>('/review-queue', async (req, reply) => {
    const type = req.query.type ? (TYPES.includes(req.query.type as ReviewType) ? (req.query.type as ReviewType) : undefined) : null
    const status = req.query.status ? (STATUSES.includes(req.query.status as ReviewStatus) ? (req.query.status as ReviewStatus) : undefined) : 'pending'
    if (type === undefined || status === undefined) return problemFromLegacy(reply, 400, 'invalid filter')
    // `{ items, nextCursor }`, where the cursor is the last item's id, sealed. Set only when the page
    // came back full, since the gate's over-fetching leaves no other signal.
    const limit = Math.min(100, Math.max(1, limitParam(req.query.limit) ?? 30))
    const before = openCursor(req.query.cursor, req.tenant.id, 'review-queue') ?? null
    const items = await listReviewQueue(req.db, app.fga, {
      subject: `user:${req.user.sub}`, userId: req.user.sub, spaceId: req.query.spaceId ?? null, type, status, before, limit,
    })
    if (items === null) return problem(reply, 403, 'forbidden', 'forbidden')
    const last = items[items.length - 1]
    return { items, nextCursor: last && items.length >= limit ? sealCursor(last.id, req.tenant.id, 'review-queue') : null }
  })

  app.get('/review-queue/count', async (req) => reviewQueueCount(req.db, app.fga, { subject: `user:${req.user.sub}` }))
}
