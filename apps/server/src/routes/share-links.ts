import { captureError } from '@wikistead/hooks'
import type { FastifyInstance } from 'fastify'
import type { OpenFgaClient } from '@openfga/sdk'
import { check, writeTuples, deleteTuples, isAlreadyConverged, runInAuthzScope, SYSTEM_SCOPE } from '@wikistead/authz'
import { mintGuestToken, verifyGuestToken } from '@wikistead/auth'
import { resolveEntitlements } from '@wikistead/entitlements'
import { emit } from '@wikistead/events'
import type { Capability, ResourceRef } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { reportLinkVisit } from '../funnel/sink.js'
import { withTenantTx, listActiveTenantIds } from '../db/index.js'
import { resolveTenantFromHost, loadTenant } from '../tenant.js'
import type { TenantDb } from '../db/index.js'
import { hashSharePassword, needsSharePasswordRehash, verifySharePassword } from './share-link-password.js'
import type IORedis from 'ioredis'
import { problem, problemFromLegacy, tooManyRequests } from '../problem.js'
import { openCursor, sealNext } from '../pagination-cursor.js'
import { maskLinkId, maskLogLine } from '../log-url.js'
import { readIntEnv } from '../env-number.js'

// Rate limits for the public share-link exchange: fixed-window counters in Valkey, shared across
// replicas. The per-IP bucket guards against brute force, and the per-link bucket caps hammering one id.
// Every visitor of a link counts in its bucket, and people in one office share an address, so both leave
// room for a whole meeting or a posted link. Passwords have their own, narrower limits below.
// Overridable by env (e2e raises them because the whole suite runs from one IP).
const EXCHANGE_RL_WINDOW_S = 60
const EXCHANGE_RL_IP_MAX = readIntEnv('EXCHANGE_RL_IP_MAX', process.env.EXCHANGE_RL_IP_MAX, 120, { min: 0 })
const EXCHANGE_RL_LINK_MAX = readIntEnv('EXCHANGE_RL_LINK_MAX', process.env.EXCHANGE_RL_LINK_MAX, 600, { min: 0 })

// How long a guest session may keep renewing, counted from the visitor's first entry (the `ses` claim),
// not from the current token. Twelve hours: a working session never reaches it, but a token taken
// from a tab left open overnight stops working. Deliberately a constant with no env override.
export const GUEST_SESSION_CEILING_SECONDS = 12 * 60 * 60

// The refresh has its own budget. Sharing the exchange buckets would cap a link at roughly 25
// concurrent guests. A per-session bucket works because the pseudonym is stable across refreshes. The
// per-IP bucket is checked before the token is parsed, so unauthenticated floods are bounded too.
const REFRESH_RL_IP_MAX = readIntEnv('REFRESH_RL_IP_MAX', process.env.REFRESH_RL_IP_MAX, 120, { min: 0 })
const REFRESH_RL_LINK_MAX = readIntEnv('REFRESH_RL_LINK_MAX', process.env.REFRESH_RL_LINK_MAX, 600, { min: 0 })
const REFRESH_RL_SESSION_MAX = readIntEnv('REFRESH_RL_SESSION_MAX', process.env.REFRESH_RL_SESSION_MAX, 20, { min: 0 })

// Wrong-password throttle: per (link, IP) 5/min and per link 30/hour, fixed-window, bumped only when a
// submitted password is rejected.
const PW_RL_WINDOW_S = 60
const PW_RL_IP_MAX = 5
const PW_RL_HOUR_S = 3600
const PW_RL_LINK_MAX = 30

// Fixed-window counter: INCR, set the TTL on the first hit, return whether still within `max`.
async function bumpRateBucket(valkey: IORedis, key: string, max: number): Promise<boolean> {
  const n = await valkey.incr(key)
  if (n === 1) await valkey.expire(key, EXCHANGE_RL_WINDOW_S)
  return n <= max
}
// Same as bumpRateBucket with an explicit window (the password buckets use 60 s and 3600 s, and the refresh
// buckets share the 60 s window).
async function bumpDurationBucket(valkey: IORedis, key: string, windowS: number, max: number): Promise<boolean> {
  const n = await valkey.incr(key)
  if (n === 1) await valkey.expire(key, windowS)
  return n <= max
}
// Read-only check of a wrong-password bucket, so the preHandler can reject a brute-forcer early. Only a
// wrong password ever raises the count.
async function peekRateBucket(valkey: IORedis, key: string, max: number): Promise<boolean> {
  const v = await valkey.get(key)
  return (v == null ? 0 : Number(v)) < max
}

interface ShareLinkRow {
  id: string
  tenant_id: string
  resource_type: string
  resource_id: string
  capability: string
  expires_at: Date | null
  created_by: string
  created_at: Date
  revoked_at: Date | null
  password_hash?: string | null // null = no password
}
export interface ShareLink {
  id: string
  resource: ResourceRef
  capability: Capability
  expiresAt: string | null
  createdAt: string
}
function toShareLink(r: ShareLinkRow): ShareLink {
  return {
    id: r.id,
    resource: { type: r.resource_type as ResourceRef['type'], id: r.resource_id },
    capability: r.capability as Capability,
    expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
    createdAt: r.created_at.toISOString(),
  }
}

// The FGA relation a share link writes:
//  - page: view -> 'view_direct', edit -> 'edit_direct' (`view`/`edit` are computed, so the grant goes
//    to the cascading `*_direct` leaf). Commenting is a resource setting outside the link's capability: a
//    guest comments via a view link when comments are open.
//  - space: view -> 'viewer', edit -> 'editor'.
function relationForResource(type: ResourceRef['type'], capability: Capability): 'view_direct' | 'edit_direct' | 'viewer' | 'editor' {
  if (type === 'space') {
    // `space#editor` is inherited by every published, non-private page via page#edit_from_space. It
    // cannot reach space templates (viewer_member references editor_member). Issuing one also needs the
    // spaceEditLink entitlement, checked in createShareLink.
    if (capability === 'edit') return 'editor'
    if (capability !== 'view') throw Object.assign(new Error('space links are view or edit'), { statusCode: 400 })
    return 'viewer'
  }
  // page: view and edit are shareable. The grant is direct, on the `*_direct` leaf, so a link on a
  // parent page cascades to its children. Revoke and the sweep read the same leaf.
  if (capability === 'view') return 'view_direct'
  if (capability === 'edit') return 'edit_direct'
  throw Object.assign(new Error('capability must be view or edit'), { statusCode: 400 })
}

const guestCfg = {
  secret: process.env.GUEST_TOKEN_SECRET!,
  ttlSeconds: readIntEnv('GUEST_TOKEN_TTL_SECONDS', process.env.GUEST_TOKEN_TTL_SECONDS, 300, { min: 0 }),
}

// ── Service functions ──────────────────────────────────────────────────────

// Share-class gate for a page or space. On a page `share` suffices (it includes managers). On a space
// `sharer` has no manager union, so `share` or `manage` is accepted.
//
// It is also the link gate: on a page an editor passes via `link_share`, but only for a link no higher
// than their own capability (`edit` for an edit link, `view` for a view link).
async function requireShareOnResource(fga: OpenFgaClient, userId: string, resource: ResourceRef, capability: Capability | null): Promise<void> {
  if (await check(fga, `user:${userId}`, 'share', resource)) return
  if (resource.type === 'space' && (await check(fga, `user:${userId}`, 'manage', resource))) return
  if (resource.type === 'page' && (await check(fga, `user:${userId}`, 'linkShare', resource))) {
    if (capability == null || (await check(fga, `user:${userId}`, capability === 'edit' ? 'edit' : 'view', resource))) return
  }
  throw Object.assign(new Error('forbidden'), { statusCode: 403 })
}


// A trashed page is absent to share operations. The model keeps admin verbs alive on trash for
// restore/purge, so the route has to refuse it.
async function requirePageNotTrashed(db: TenantDb, resource: ResourceRef): Promise<void> {
  if (resource.type !== 'page') return
  const [row] = await db.sql<[{ deleted_root_id: string | null }?]>`SELECT deleted_root_id FROM pages WHERE id = ${resource.id}`
  if (!row || row.deleted_root_id) throw Object.assign(new Error('not found'), { statusCode: 404 })
}

// Create a share link for a page or a space. Requires the `share` class on the resource (see
// `requireShareOnResource`, which also passes managers), or a page editor issuing a link no higher than their
// own capability.
export async function createShareLink(
  db: TenantDb,
  fga: OpenFgaClient,
  args: {
    tenantId: string
    plan: string
    userId: string
    resource: ResourceRef
    capability: Capability
    expiresInSeconds: number | null
    /** An absolute expiry (ISO 8601, any offset). Wins over `expiresInSeconds` when both are sent. */
    expiresAt?: string | null
    password?: string | null // optional password (set at issuance only)
  },
): Promise<ShareLink> {
  if (args.resource.type !== 'page' && args.resource.type !== 'space') {
    throw Object.assign(new Error('only page or space links are supported'), { statusCode: 400 })
  }
  // Entitlement gate at issuance only: plans without guest access cannot create links, but existing
  // links keep working.
  if (!resolveEntitlements(args.plan).guestAccess) {
    throw Object.assign(new Error('share links not available on this plan'), { statusCode: 402 })
  }
  const relation = relationForResource(args.resource.type, args.capability)

  await requireShareOnResource(fga, args.userId, args.resource, args.capability) // editors issue up to their level
  await requirePageNotTrashed(db, args.resource)

  // Space edit links have their own entitlement. Checked after the share gate, so a caller without
  // share rights gets a 403 and learns nothing about the plan.
  if (args.resource.type === 'space' && args.capability === 'edit' && !resolveEntitlements(args.plan).spaceEditLink) {
    throw Object.assign(new Error('space edit links not available on this plan'), { statusCode: 402 })
  }

  const expiresAt = resolveShareExpiry(args.expiresInSeconds, args.expiresAt ?? null)
  // Hash the optional password outside the transaction (the KDF is slow). Blank counts as none.
  const pw = args.password?.trim() ? args.password : null
  const passwordHash = pw ? await hashSharePassword(pw) : null

  // Row and FGA grant in one transaction, so an FGA failure rolls back. resource_type is stored as-is so
  // revoke deletes exactly the right tuple.
  const row = await db.tx(async (tx) => {
    const [r] = await tx<ShareLinkRow[]>`
      INSERT INTO share_links (tenant_id, resource_type, resource_id, capability, expires_at, created_by, password_hash)
      VALUES (${args.tenantId}, ${args.resource.type}, ${args.resource.id}, ${args.capability},
              ${expiresAt}, ${`user:${args.userId}`}, ${passwordHash})
      RETURNING id, tenant_id, resource_type, resource_id, capability, expires_at, created_by, created_at, revoked_at
    `
    await writeTuples(fga, [
      {
        user: `share_link:${r.id}`,
        relation,
        object: `${args.resource.type}:${args.resource.id}`, // page:<id> | space:<id>
        // Time-bounded links get the non_expired condition, and permanent links get none.
        ...(expiresAt
          ? { condition: { name: 'non_expired', context: { expires_at: expiresAt.toISOString() } } }
          : {}),
      },
    ])
    return r
  })
  return toShareLink(row as ShareLinkRow)
}

/** Maximum share-link lifetime. A link is a standing grant, so a typo must not make it open-ended. */
export const SHARE_LINK_MAX_LIFETIME_DAYS = 365

function expiryError(code: string, message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400, code })
}

/**
 * Turns the requested expiry into the instant stored on the row and in the `non_expired` condition.
 * Accepts a relative `expiresInSeconds` or an absolute `expiresAt`. Neither means a permanent link.
 * The instant must be in the future and within SHARE_LINK_MAX_LIFETIME_DAYS. Out-of-range requests
 * are refused outright, so the caller never misunderstands when the link stops working.
 */
export function resolveShareExpiry(inSeconds: number | null | undefined, at: string | null | undefined, now = Date.now()): Date | null {
  let when: number
  if (at != null) {
    if (typeof at !== 'string') throw expiryError('share_expiry_invalid', 'expiresAt must be an ISO 8601 timestamp')
    when = Date.parse(at)
    if (!Number.isFinite(when)) throw expiryError('share_expiry_invalid', 'expiresAt must be an ISO 8601 timestamp')
  } else if (inSeconds != null) {
    if (typeof inSeconds !== 'number' || !Number.isFinite(inSeconds)) throw expiryError('share_expiry_invalid', 'expiresInSeconds must be a number')
    when = now + inSeconds * 1000
  } else {
    return null
  }
  if (when <= now) throw expiryError('share_expiry_past', 'the expiry must be in the future')
  if (when > now + SHARE_LINK_MAX_LIFETIME_DAYS * 86_400_000) {
    throw expiryError('share_expiry_too_far', `the expiry may be at most ${SHARE_LINK_MAX_LIFETIME_DAYS} days away`)
  }
  return new Date(when)
}

/** How many share links one response may carry. */
export const SHARE_LINKS_PAGE_LIMIT = 100

export interface ShareLinksPage { links: ShareLink[]; nextCursor: string | null }

// List a resource's active share links (page or space). Requires the `share` class (`share` on a page,
// `share` or `manage` on a space, see `requireShareOnResource`), or a page editor. An unpassworded
// link id is its own credential, so whoever can list links can hand out access.
export async function listShareLinks(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { resource: ResourceRef; userId: string; limit?: number; cursor?: string },
): Promise<ShareLinksPage> {
  await requireShareOnResource(fga, args.userId, args.resource, null)
  await requirePageNotTrashed(db, args.resource)
  // Links are never pruned, so the list is paged, and both list routes go through this query. The cursor
  // uses an epoch because the driver drops microseconds from timestamp parameters, and on this DESC walk
  // that would skip links, leaving them unrevocable from the UI. `id` breaks ties for links created in
  // the same instant.
  const limit = Math.min(500, Math.max(1, args.limit ?? SHARE_LINKS_PAGE_LIMIT))
  const bar = args.cursor?.indexOf('|') ?? -1
  const after = args.cursor && bar > 0 ? { at: args.cursor.slice(0, bar), id: args.cursor.slice(bar + 1) } : null
  const rows = await db.sql<(ShareLinkRow & { cursor_at: string })[]>`
    SELECT id, tenant_id, resource_type, resource_id, capability, expires_at, created_by, created_at, revoked_at,
           extract(epoch from created_at)::text AS cursor_at
    FROM share_links
    WHERE resource_type = ${args.resource.type} AND resource_id = ${args.resource.id} AND revoked_at IS NULL
      ${after ? db.sql`AND (created_at, id) < (to_timestamp(${after.at}::numeric), ${after.id})` : db.sql``}
    ORDER BY created_at DESC, id DESC
    LIMIT ${limit + 1}
  `
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const last = page[page.length - 1]
  return {
    links: page.map(toShareLink),
    nextCursor: hasMore && last ? `${last.cursor_at}|${last.id}` : null,
  }
}

/**
 * Every live link on a resource, walking every page until `nextCursor` is null. The share dialog
 * needs the whole set, since it is the only place a link can be revoked.
 */
export async function listAllShareLinks(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { resource: ResourceRef; userId: string },
): Promise<ShareLink[]> {
  const out: ShareLink[] = []
  let cursor: string | undefined
  do {
    const page: ShareLinksPage = await listShareLinks(db, fga, { ...args, ...(cursor ? { cursor } : {}) })
    out.push(...page.links)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return out
}

// Revoke: delete the FGA tuple (takes effect immediately) and stamp revoked_at.
export async function revokeShareLink(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { id: string; userId: string; tenantId: string },
): Promise<void> {
  const [row] = await db.sql<ShareLinkRow[]>`
    SELECT id, tenant_id, resource_type, resource_id, capability, expires_at, created_by, created_at, revoked_at
    FROM share_links WHERE id = ${args.id}
  `
  if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })

  const resource: ResourceRef = { type: row.resource_type as ResourceRef['type'], id: row.resource_id }
  await requireShareOnResource(fga, args.userId, resource, row.capability as Capability) // whoever may issue it may revoke it
  await requirePageNotTrashed(db, resource)

  // Idempotent: the tuple may already be gone (double revoke or drift), which counts as success.
  try {
    await deleteTuples(fga, [
      {
        user: `share_link:${row.id}`,
        relation: relationForResource(resource.type, row.capability as Capability),
        object: `${resource.type}:${row.resource_id}`, // page:<id> | space:<id>
      },
    ])
  } catch (err) {
    if (!isAlreadyConverged(err)) throw err
  }
  await db.sql`UPDATE share_links SET revoked_at = now() WHERE id = ${args.id}`
  emit({ type: 'share_link.revoked', tenantId: args.tenantId, shareLinkId: row.id, pageId: row.resource_id, actorId: args.userId })
}

export interface RevokeShareLinksResult {
  revoked: { id: string; pageId: string }[]; // FGA cleared and DB revoked (emit after the caller commits)
  failed: string[]; // FGA delete failed. Left revoked_at IS NULL so a re-run retries
}

// Revoke every active share link on a resource, used when a page is made private (a page link is a
// direct grant, so `but not private` doesn't cut it).
//
// Runs after the private change commits: the private marker is an FGA write that can't roll back, and
// rolling back the search reindex on a revoke failure would leave the page indexed as public. A failed
// tuple delete is logged and the link left active for a later revoke or sweep. "did not exist" counts
// as cleared. Cleared links are marked revoked in one transaction. The caller emits
// `share_link.revoked` after it commits.
export async function revokeResourceShareLinks(
  db: TenantDb, fga: OpenFgaClient, resource: ResourceRef, _tenantId: string, _actorId: string,
): Promise<RevokeShareLinksResult> {
  const rows = await db.sql<ShareLinkRow[]>`
    SELECT id, resource_type, resource_id, capability FROM share_links
    WHERE resource_type = ${resource.type} AND resource_id = ${resource.id} AND revoked_at IS NULL`
  const cleared: ShareLinkRow[] = [];
  const failed: string[] = [];
  for (const row of rows) {
    try {
      await deleteTuples(fga, [{
        user: `share_link:${row.id}`,
        relation: relationForResource(resource.type, row.capability as Capability),
        object: `${resource.type}:${row.resource_id}`,
      }])
      cleared.push(row)
    } catch (err) {
      // "did not exist" counts as cleared. Any other error leaves the link active and records it for the
      // retry sweep, without aborting the other links.
      if (isAlreadyConverged(err)) cleared.push(row)
      else { failed.push(row.id); captureError(err, { worker: 'share-link-revoke' }); console.error('[share-link:revoke-fga-failed]', { linkId: maskLinkId(row.id), resource, err: maskLogLine(String(err)) }) }
    }
  }
  // Mark exactly the cleared links revoked, in one transaction. `AND revoked_at IS NULL` keeps a re-run
  // idempotent.
  if (cleared.length) {
    await db.tx(async (tx) => {
      for (const row of cleared) await tx`UPDATE share_links SET revoked_at = now() WHERE id = ${row.id} AND revoked_at IS NULL`
    })
  }
  // Record a durable marker for FGA failures so the sweep retries exactly these links. "Private with a
  // NULL revoked_at" cannot tell a failed revoke from a legitimate link. If writing the marker fails,
  // fall back to the log, and a later revoke of the same resource retries it.
  if (failed.length) {
    try {
      await db.tx(async (tx) => {
        for (const id of failed) await tx`UPDATE share_links SET revoke_failed_at = now() WHERE id = ${id} AND revoked_at IS NULL`
      })
    } catch (err) {
      captureError(err, { worker: 'share-link-revoke' })
      console.error('[share-link:revoke-mark-failed]', { failed: failed.map(maskLinkId), err: String(err) })
    }
  }
  return { revoked: cleared.map((r) => ({ id: r.id, pageId: r.resource_id })), failed }
}

// Retry the FGA deletes recorded by revokeResourceShareLinks. Only links with revoke_failed_at set are
// touched. On success the revoke is completed and the marker cleared. A still-failing delete keeps the
// marker for the next run.
//
// share_links has FORCE RLS, so the sweep enumerates tenants (no RLS on that table) and processes each
// under its own tenant scope. Returns the number of links fixed.
export async function sweepShareLinkRevokeFailures(fga: OpenFgaClient): Promise<number> {
  // Shared tenant enumeration (see registry.ts).
  const tenants = await listActiveTenantIds(pool)
  let healed = 0
  for (const { id: tenantId } of tenants) {
    try {
      const rows = await withTenantTx(tenantId, async (tx) => {
        return tx<Pick<ShareLinkRow, 'id' | 'resource_type' | 'resource_id' | 'capability'>[]>`
          SELECT id, resource_type, resource_id, capability FROM share_links
          WHERE revoke_failed_at IS NOT NULL AND revoked_at IS NULL`
      })
      for (const row of rows) {
        const resource: ResourceRef = { type: row.resource_type as ResourceRef['type'], id: row.resource_id }
        try {
          await deleteTuples(fga, [{
            user: `share_link:${row.id}`,
            relation: relationForResource(resource.type, row.capability as Capability),
            object: `${resource.type}:${row.resource_id}`,
          }])
        } catch (err) {
          // "did not exist": already gone, so complete the revoke below. Any other error: keep the
          // marker and retry next time.
          if (!isAlreadyConverged(err)) continue
        }
        // The tuple is gone: finish the revoke and clear the marker.
        await withTenantTx(tenantId, async (tx) => {
          await tx`UPDATE share_links SET revoked_at = now(), revoke_failed_at = NULL WHERE id = ${row.id} AND revoked_at IS NULL`
        })
        healed++
      }
    } catch {
      // Leave this tenant's marked rows for the next run (FGA down or a transient DB error).
    }
  }
  return healed
}

// Start the periodic revoke-failure sweep. Called from the server entry, outside buildApp, so tests do not
// get a stray timer. The `running` guard prevents overlap within an instance, and `revoked_at IS NULL`
// keeps it idempotent across instances.
export function startShareLinkSweepWorker(fga: OpenFgaClient, intervalMs = 60000): () => void {
  let running = false
  const timer = setInterval(async () => {
    if (running) return
    running = true
    try {
      // Runs outside any request, so it declares an explicit unrestricted scope.
      await runInAuthzScope(SYSTEM_SCOPE, () => sweepShareLinkRevokeFailures(fga))
    } catch (err) {
      captureError(err, { worker: 'share-link-sweep' })
      /* next tick retries */
    } finally {
      running = false
    }
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

export interface MintedGuestToken {
  token: string
  docName: string
  capability: Capability
  readOnly: boolean
}

// Public landing: mint a short-lived guest token for a link id. No auth, because the link id is the
// capability. The tenant comes from the Host and RLS stays on.
// `null` means a dead link (unknown, revoked, expired, or FGA-denied) and is answered with a 404 that
// does not reveal whether the link exists or has a password. `'password_required'` means a live link
// with a missing or wrong password (indistinguishable). The password check runs only after every
// dead-link check, so a dead link never reports `password_required`.
export type MintResult = MintedGuestToken | null | 'password_required'

// What a refresh carries over from the presented token. Both fields come only from a verified token,
// never from the request body: `anonId` is the attribution key for guest pages and edits (and for
// rollback by actor), so accepting it as input would let one guest act under another's name.
export interface CarriedSession {
  anonId?: string
  ses?: number
}

export interface MintOptions {
  password?: string | null
  carry?: CarriedSession
  // The presented token counts as proof of the password for a bounded time from first entry. Set only
  // by the refresh route after verifying the token's signature, link id, tenant and session ceiling.
  // Otherwise a refresh would prompt for the password every five minutes.
  passwordProvenByToken?: boolean
}

export async function mintTokenForShareLink(
  fga: OpenFgaClient,
  tenantId: string,
  id: string,
  opts: MintOptions = {},
): Promise<MintResult> {
  // Quick first pass under RLS to reject obviously dead links before calling FGA. Not the security gate.
  const row = (await withTenantTx(tenantId, async (tx) => {
    const [r] = await tx<ShareLinkRow[]>`
      SELECT id, tenant_id, resource_type, resource_id, capability, expires_at, created_by, created_at, revoked_at, password_hash
      FROM share_links WHERE id = ${id}
    `
    return r ?? null
  })) as ShareLinkRow | null

  if (!row) return null
  if (row.revoked_at) return null
  if (row.expires_at && row.expires_at.getTime() <= Date.now()) return null

  const resource: ResourceRef = { type: row.resource_type as ResourceRef['type'], id: row.resource_id }
  const capability = row.capability as Capability

  // The authoritative gate: the FGA grant must still be live, including the non_expired condition at
  // current_time. Revocation holds even if the row and tuple diverge (e.g. the tuple was deleted but
  // the revoked_at update failed). The token carries the resource so collab authorizes the right
  // pages (a space token covers any published page in the space).
  const allowed = await check(fga, `share_link:${row.id}`, capability, resource, {
    current_time: new Date().toISOString(),
  })
  if (!allowed) return null

  // Password check last, after every dead-link check, so a dead link never gets here (dead: 404, live
  // with password: 401). A wrong and a missing password give the same result.
  if (row.password_hash && !opts.passwordProvenByToken) {
    const password = opts.password
    if (!password || !(await verifySharePassword(password, row.password_hash))) return 'password_required'
    // Rehash old-format or weaker hashes while the plaintext is available. The KDF runs before the
    // write and outside any transaction, so a pooled connection is not held during scrypt.
    const stale = row.password_hash
    if (needsSharePasswordRehash(stale)) {
      try {
        const fresh = await hashSharePassword(password)
        // Conditional on the verified value, so concurrent entries cannot overwrite each other.
        await withTenantTx(tenantId, async (tx) => {
          await tx`UPDATE share_links SET password_hash = ${fresh} WHERE id = ${row.id} AND password_hash = ${stale}`
        })
      } catch (err) {
        // Never fail the entry over a rehash, since the visitor proved the password.
        console.error('[share-links] password re-hash failed (entry still granted)', err)
      }
    }
  }

  // Token TTL is the shorter of the configured guest TTL and the link's remaining life. It bounds new
  // connections and renewals. An open collab connection is unaffected (Hocuspocus does not re-read the token).
  // Collab closes those itself on revoke, at expires_at, and on its periodic re-check.
  let ttl = guestCfg.ttlSeconds
  if (row.expires_at) {
    const remaining = Math.floor((row.expires_at.getTime() - Date.now()) / 1000)
    ttl = Math.max(1, Math.min(ttl, remaining))
  }

  const token = await mintGuestToken(
    { secret: guestCfg.secret, ttlSeconds: ttl },
    { tenantId, shareLinkId: row.id, resource, capability, ...opts.carry },
  )
  // A page link maps to one collab doc. A space link has none, so the client uses the space marker and
  // connects per page.
  const docName = resource.type === 'space' ? `t:${tenantId}:s:${resource.id}` : `t:${tenantId}:p:${resource.id}`
  return { token, docName, capability, readOnly: capability === 'view' }
}

// ── Fastify plugin ─────────────────────────────────────────────────────────

export async function shareLinksPlugin(app: FastifyInstance) {
  app.post<{ Body: { resource: ResourceRef; capability: Capability; expiresInSeconds?: number | null; expiresAt?: string | null; password?: string | null } }>(
    '/share-links',
    async (req, reply) => {
      const link = await createShareLink(req.db, app.fga, {
        tenantId: req.tenant.id,
        plan: req.tenant.plan,
        userId: req.user.sub,
        resource: req.body.resource,
        capability: req.body.capability,
        expiresInSeconds: req.body.expiresInSeconds ?? null,
        expiresAt: req.body.expiresAt ?? null,
        password: req.body.password ?? null, // optional, set at issuance only
      })
      return reply.code(201).send(link)
    },
  )

  // Both list routes share `paging()` so they offer the same controls.
  const paging = (q: { limit?: string; cursor?: string }, tenantId: string, scope: string) => {
    const limit = Number.parseInt(q.limit ?? '', 10)
    const cursor = openCursor(q.cursor, tenantId, scope)
    return { ...(Number.isFinite(limit) ? { limit } : {}), ...(cursor ? { cursor } : {}) }
  }

  app.get<{ Params: { pageId: string }; Querystring: { limit?: string; cursor?: string } }>('/pages/:pageId/share-links', async (req) => {
    const scope = `share-links:page:${req.params.pageId}`
    const page = await listShareLinks(req.db, app.fga, { resource: { type: 'page', id: req.params.pageId }, userId: req.user.sub, ...paging(req.query, req.tenant.id, scope) })
    return { ...page, nextCursor: sealNext(page.nextCursor, req.tenant.id, scope) }
  })

  app.get<{ Params: { spaceId: string }; Querystring: { limit?: string; cursor?: string } }>('/spaces/:spaceId/share-links', async (req) => {
    const scope = `share-links:space:${req.params.spaceId}`
    const page = await listShareLinks(req.db, app.fga, { resource: { type: 'space', id: req.params.spaceId }, userId: req.user.sub, ...paging(req.query, req.tenant.id, scope) })
    return { ...page, nextCursor: sealNext(page.nextCursor, req.tenant.id, scope) }
  })

  app.delete<{ Params: { id: string } }>('/share-links/:id', async (req, reply) => {
    await revokeShareLink(req.db, app.fga, { id: req.params.id, userId: req.user.sub, tenantId: req.tenant.id })
    return reply.code(204).send()
  })

  // Public and unauthenticated (under /public/, skipped by the auth hook). Two fixed-window buckets in
  // Valkey, per client IP and per link id, are checked in a preHandler before the lookup, so a 429 is
  // returned for valid and unknown ids alike and never reveals whether a link exists. Implemented
  // directly on ioredis because @fastify/rate-limit cannot express two ordered buckets.
  app.post<{ Params: { id: string }; Body: { password?: string } }>(
    '/public/share-links/:id/token',
    {
      preHandler: async (req, reply) => {
        const ip = req.ip
        const id = req.params.id
        // Check the wrong-password buckets first so a brute-forcer hits the narrower limit. They only
        // count links that reached the password check (past every dead-link check), so their 429 reveals
        // nothing a 401 did not already.
        const pwIpOk = await peekRateBucket(app.valkey, `rl:slxpw:ip:${id}:${ip}`, PW_RL_IP_MAX)
        const pwLinkOk = await peekRateBucket(app.valkey, `rl:slxpw:link:${id}`, PW_RL_LINK_MAX)
        if (!pwIpOk || !pwLinkOk) {
          const ttl = await app.valkey.ttl(pwIpOk ? `rl:slxpw:link:${id}` : `rl:slxpw:ip:${id}:${ip}`)
          return tooManyRequests(reply, { code: 'rate_limited', retryAfterS: ttl, detail: 'too many requests' })
        }
        // Bump both general buckets regardless of outcome, so the result reveals nothing about the
        // lookup. 429 if either is over.
        const okIp = await bumpRateBucket(app.valkey, `rl:slx:ip:${ip}`, EXCHANGE_RL_IP_MAX)
        const okLink = await bumpRateBucket(app.valkey, `rl:slx:link:${id}`, EXCHANGE_RL_LINK_MAX)
        if (!okIp || !okLink) {
          const ttl = await app.valkey.ttl(okIp ? `rl:slx:link:${id}` : `rl:slx:ip:${ip}`)
          return tooManyRequests(reply, { code: 'rate_limited', retryAfterS: ttl, detail: 'too many requests' })
        }
      },
    },
    async (req, reply) => {
      const { slug, domain } = resolveTenantFromHost(req.headers.host ?? '')
      const tenant = await loadTenant(slug, domain)
      // Same 404 for an unknown tenant.
      if (!tenant) return problem(reply, 404, 'not_found', 'not found')

      // After the session ceiling the client comes back here with the token it still holds. A valid
      // token for the same link and tenant keeps its pseudonym, so the session keeps the name its pages
      // were created under. An expired token carries nothing over, and the body is never read for it.
      //
      // `ses` is not carried: this is a new session with the password checked again. On a password-less
      // link that resets the ceiling, which grants nothing extra since the token holder already has the
      // link id.
      const presented = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
      const continuing = presented ? await verifyGuestToken(guestCfg, presented).catch(() => null) : null
      const carriedAnonId =
        continuing && continuing.shareLinkId === req.params.id && continuing.tenantId === tenant.id
          ? continuing.anonId
          : undefined

      const minted = await mintTokenForShareLink(app.fga, tenant.id, req.params.id, {
        password: req.body?.password,
        ...(carriedAnonId ? { carry: { anonId: carriedAnonId } } : {}),
      })
      // Funnel count: only a minted token is a visit. The call takes no argument, so nothing about the
      // visitor is recorded.
      if (minted && minted !== 'password_required') reportLinkVisit()
      if (minted === 'password_required') {
        // Bump the wrong-password buckets only when a password was submitted. The client first posts
        // without one to discover that a password is needed (twice under React StrictMode), and counting
        // that would lock the user out after a single typo. The 401 is identical either way.
        const submittedPassword = typeof req.body?.password === 'string' && req.body.password.length > 0
        if (submittedPassword) {
          const ip = req.ip
          await bumpDurationBucket(app.valkey, `rl:slxpw:ip:${req.params.id}:${ip}`, PW_RL_WINDOW_S, PW_RL_IP_MAX)
          await bumpDurationBucket(app.valkey, `rl:slxpw:link:${req.params.id}`, PW_RL_HOUR_S, PW_RL_LINK_MAX)
        }
        return problemFromLegacy(reply, 401, 'password_required')
      }
      if (!minted) return problem(reply, 404, 'not_found', 'not found')
      return reply.send(minted)
    },
  )

  // Token refresh: a guest token lives 300 seconds, and the public mint would roll a new pseudonym each
  // time, resetting every rate limit keyed on it.
  //
  // A `/public/` route that verifies the bearer itself. A `config: { guest }` route would not do: it
  // would prefer a session cookie (an admin tab would answer as the admin) and would refuse a `view`
  // token on an `edit` route. The auth hook skips `/public/`, so the Host is resolved here.
  //
  // Re-runs the exchange's checks (row state, FGA at `current_time`), so revocation takes effect
  // immediately and the TTL stays within the link's remaining life.
  app.post<{ Params: { id: string }; Body: { anonId?: string } }>(
    '/public/share-links/:id/token/refresh',
    {
      preHandler: async (req, reply) => {
        const ok = await bumpDurationBucket(app.valkey, `rl:slrf:ip:${req.ip}`, EXCHANGE_RL_WINDOW_S, REFRESH_RL_IP_MAX)
        if (!ok) {
          const ttl = await app.valkey.ttl(`rl:slrf:ip:${req.ip}`)
          return tooManyRequests(reply, { code: 'rate_limited', retryAfterS: ttl, detail: 'too many requests' })
        }
      },
    },
    async (req, reply) => {
      // Any problem with the token (signature, typ, expiry) is a 401, distinct from a dead link, so the
      // client can fall back to a fresh exchange.
      const presented = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
      const claims = presented ? await verifyGuestToken(guestCfg, presented).catch(() => null) : null
      if (!claims) return problemFromLegacy(reply, 401, 'unauthorized')

      // Every link-related failure is the same 404 as on the exchange.
      const { slug, domain } = resolveTenantFromHost(req.headers.host ?? '')
      const tenant = await loadTenant(slug, domain)
      if (!tenant) return problem(reply, 404, 'not_found', 'not found')
      // The row is read under the Host tenant's RLS, so a foreign token would 404 anyway. This makes
      // the rule explicit.
      if (claims.shareLinkId !== req.params.id || claims.tenantId !== tenant.id) {
        return problem(reply, 404, 'not_found', 'not found')
      }

      // Session ceiling. `ses` is the session's first entry, and older tokens without it fall back to
      // `iat`, which ends the session sooner. Past the ceiling the visitor goes through the link again
      // (including the password). This reveals nothing about the link, only about the caller's own token.
      const startedAt = claims.ses ?? claims.iat
      if (Math.floor(Date.now() / 1000) - startedAt >= GUEST_SESSION_CEILING_SECONDS) {
        return problemFromLegacy(reply, 401, 'session_ended')
      }

      const okLink = await bumpDurationBucket(app.valkey, `rl:slrf:link:${req.params.id}`, EXCHANGE_RL_WINDOW_S, REFRESH_RL_LINK_MAX)
      const okSession = claims.anonId
        ? await bumpDurationBucket(app.valkey, `rl:slrf:anon:${tenant.id}:${claims.anonId}`, EXCHANGE_RL_WINDOW_S, REFRESH_RL_SESSION_MAX)
        : true
      if (!okLink || !okSession) {
        const ttl = await app.valkey.ttl(okLink ? `rl:slrf:anon:${tenant.id}:${claims.anonId}` : `rl:slrf:link:${req.params.id}`)
        return tooManyRequests(reply, { code: 'rate_limited', retryAfterS: ttl, detail: 'too many requests' })
      }

      const minted = await mintTokenForShareLink(app.fga, tenant.id, req.params.id, {
        // Both come from the verified token, never the body (see CarriedSession).
        carry: { anonId: claims.anonId, ses: startedAt },
        // The token proves the password was entered once, and the ceiling above bounds how long that holds.
        passwordProvenByToken: true,
      })
      // Not counted as a visit: a session continuing is not a new visitor.
      if (!minted || minted === 'password_required') return problem(reply, 404, 'not_found', 'not found')
      return reply.send(minted)
    },
  )
}
