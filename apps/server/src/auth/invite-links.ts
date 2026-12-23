// The workspace invite link: one reusable link through which anyone with a verified address can join
// as a member, using the same seat check as invites (invites.ts). Only a hash is used for lookup, and the
// encrypted token lets an admin copy the link again. Every dead link answers the same way.
// A full paid workspace refuses the join and never buys a seat. No link works while SCIM provisioning
// is active, because the identity provider owns membership.
import { createHash, randomBytes } from 'node:crypto'
import type { Sql } from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import type IORedis from 'ioredis'
import type { TenantDb } from '../db/index.js'
import { emailDomain } from './enroll-policy.js'
import { normalizeDomain } from './enroll-domains.js'
import { encryptSecret, decryptSecret } from './secret-crypto.js'
import {
  enrolUnderSeatCap, hashInviteToken, isMember, lockSeats, InviteRefused, reportRefusal,
  type InviteLog, type SeatTenant,
} from './invites.js'
import { checkInviteAddressCode, mintInviteAddressCode, spendInviteAddressCode } from './invite-address-proof.js'

export const INVITE_LINK_PREFIX = 'wil_'
/** Whether a token is a workspace invite link rather than an emailed invite. */
export function isInviteLinkToken(token: string | null | undefined): boolean {
  return typeof token === 'string' && token.startsWith(INVITE_LINK_PREFIX)
}

/** Expiry choices in days, where `null` is never. */
export const INVITE_LINK_EXPIRY_DAYS = [1, 7, 30, 90] as const
export const INVITE_LINK_DEFAULT_EXPIRY_DAYS = 30
/** Upper bound for the optional use limit. */
export const INVITE_LINK_MAX_USES_CAP = 10_000
/** Allowed domains per link. */
export const INVITE_LINK_MAX_DOMAINS = 20
/** Joins listed on the settings screen. */
export const INVITE_LINK_JOINS_SHOWN = 50
/** Codes per link per hour, so a link holder cannot mail strangers without bound. */
export const INVITE_LINK_CODE_SENDS_PER_HOUR = 30
/** At most one seat-refusal mail per link per window. */
const SEAT_REFUSAL_MAIL_WINDOW_MS = 24 * 3600 * 1000
/** Days before an undecided join request lapses. */
export const INVITE_LINK_REQUEST_TTL_DAYS = 30
/** Pending requests listed on the members page. */
export const INVITE_LINK_REQUESTS_SHOWN = 100

export interface InviteLinkSettings {
  /** Days from now, or `null` for never. Omitted on update = unchanged. */
  expiresInDays?: number | null
  /** `null` = no limit. */
  maxUses?: number | null
  allowedDomains?: string[]
  /** Joins need admin approval. */
  requireApproval?: boolean
}

function invalid(code: string, message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400, code })
}

/** Validate settings from a request. */
export function parseInviteLinkSettings(raw: unknown): InviteLinkSettings {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const out: InviteLinkSettings = {}
  if ('expiresInDays' in body) {
    const v = body.expiresInDays
    if (v === null) out.expiresInDays = null
    else if (typeof v === 'number' && (INVITE_LINK_EXPIRY_DAYS as readonly number[]).includes(v)) out.expiresInDays = v
    else throw invalid('invalid_expiry', `expiresInDays must be one of ${INVITE_LINK_EXPIRY_DAYS.join(', ')} or null`)
  }
  if ('maxUses' in body) {
    const v = body.maxUses
    if (v === null) out.maxUses = null
    else if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= INVITE_LINK_MAX_USES_CAP) out.maxUses = v
    else throw invalid('invalid_max_uses', `maxUses must be a whole number from 1 to ${INVITE_LINK_MAX_USES_CAP}, or null`)
  }
  if ('allowedDomains' in body) {
    const v = body.allowedDomains
    if (!Array.isArray(v)) throw invalid('invalid_domain', 'allowedDomains must be a list')
    // Accept "@example.com" and store the bare domain.
    const domains = [...new Set(v.map((d) => normalizeDomain(String(d ?? '').trim().replace(/^@/, ''))))]
    if (domains.length > INVITE_LINK_MAX_DOMAINS) throw invalid('too_many_domains', `at most ${INVITE_LINK_MAX_DOMAINS} domains`)
    out.allowedDomains = domains
  }
  if ('requireApproval' in body) {
    if (typeof body.requireApproval !== 'boolean') throw invalid('invalid_require_approval', 'requireApproval must be true or false')
    out.requireApproval = body.requireApproval
  }
  return out
}

/**
 * Whether a verified address may join. An empty list admits any. Domains match exactly, so
 * subdomains must be listed separately.
 */
export function linkDomainAllows(allowedDomains: readonly string[], email: string | null | undefined): boolean {
  if (allowedDomains.length === 0) return true
  const domain = emailDomain(email)
  return !!domain && allowedDomains.includes(domain)
}

interface LinkRow {
  id: string; token_hash: string; token_enc: string; status: string; created_by: string; created_at: Date
  expires_at: Date | null; max_uses: number | null; use_count: number; allowed_domains: string[]
  seat_refusals: number; last_seat_refusal_at: Date | null
  require_approval: boolean; last_request_mail_at: Date | null
}

function liveness(row: Pick<LinkRow, 'status' | 'expires_at' | 'max_uses' | 'use_count'>, now = new Date()): 'live' | 'expired' | 'used_up' | 'ended' {
  if (row.status !== 'active') return 'ended'
  if (row.expires_at && row.expires_at.getTime() <= now.getTime()) return 'expired'
  if (row.max_uses != null && row.use_count >= row.max_uses) return 'used_up'
  return 'live'
}

function generateLinkToken(): string {
  return `${INVITE_LINK_PREFIX}${randomBytes(32).toString('base64url')}`
}

// One writer per workspace, so concurrent regenerates leave one live link instead of a unique violation.
async function lockLinkWrites(tx: Sql, tenantId: string): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${'invite-link:' + tenantId})::bigint)`
}

const expiryFrom = (days: number | null | undefined): Date | null =>
  days == null ? null : new Date(Date.now() + days * 24 * 3600 * 1000)

/** Settings-screen view. The route builds the URL. */
export interface InviteLinkView {
  id: string
  token: string
  state: 'live' | 'expired' | 'used_up'
  createdAt: Date
  createdBy: string
  expiresAt: Date | null
  maxUses: number | null
  useCount: number
  allowedDomains: string[]
  seatRefusals: number
  lastSeatRefusalAt: Date | null
  requireApproval: boolean
}

function toView(row: LinkRow): InviteLinkView {
  const state = liveness(row)
  return {
    id: row.id, token: decryptSecret(row.token_enc), state: state === 'ended' ? 'expired' : state,
    createdAt: row.created_at, createdBy: row.created_by, expiresAt: row.expires_at, maxUses: row.max_uses,
    useCount: row.use_count, allowedDomains: row.allowed_domains, seatRefusals: row.seat_refusals,
    lastSeatRefusalAt: row.last_seat_refusal_at, requireApproval: row.require_approval,
  }
}

/** The current link, or null. Expired or used-up links are included with their state. */
export async function getInviteLink(sql: Sql): Promise<InviteLinkView | null> {
  const [row] = await sql<LinkRow[]>`SELECT * FROM invite_links WHERE status = 'active' LIMIT 1`
  return row ? toView(row) : null
}

export interface InviteLinkJoin { sub: string; name: string | null; email: string | null; joinedAt: Date; viaCurrentLink: boolean; stillMember: boolean }

/** Who joined through any link of this workspace, newest first. */
export async function listInviteLinkJoins(sql: Sql): Promise<InviteLinkJoin[]> {
  const rows = await sql<{ sub: string; name: string | null; email: string | null; joined_at: Date; current: boolean; member: boolean }[]>`
    SELECT j.sub, COALESCE(m.display_name_override, m.display_name) AS name, m.email, j.joined_at,
           (l.status = 'active') AS current, (m.sub IS NOT NULL) AS member
      FROM invite_link_joins j
      JOIN invite_links l ON l.id = j.link_id
      LEFT JOIN members m ON m.sub = j.sub
     ORDER BY j.joined_at DESC
     LIMIT ${INVITE_LINK_JOINS_SHOWN}`
  return rows.map((r) => ({ sub: r.sub, name: r.name, email: r.email, joinedAt: r.joined_at, viaCurrentLink: r.current, stillMember: r.member }))
}

/**
 * Create the link, or replace the live one in the same transaction so both never work at once.
 * Unspecified settings carry over.
 */
export async function createOrRegenerateInviteLink(
  db: TenantDb,
  args: { tenantId: string; actorSub: string; settings?: InviteLinkSettings },
): Promise<{ view: InviteLinkView; regenerated: boolean; previousId: string | null }> {
  return db.tx(async (tx) => {
    await lockLinkWrites(tx, args.tenantId)
    const [prev] = await tx<LinkRow[]>`SELECT * FROM invite_links WHERE status = 'active' LIMIT 1`
    if (prev) {
      await tx`UPDATE invite_links SET status = 'replaced', ended_at = now(), ended_by = ${args.actorSub} WHERE id = ${prev.id}`
    }
    const s = args.settings ?? {}
    // Without a new choice, keep the replaced link's expiry duration, counted from now.
    const expiresAt = 'expiresInDays' in s
      ? expiryFrom(s.expiresInDays)
      : prev
        ? (prev.expires_at ? expiryFrom(Math.max(1, Math.round((prev.expires_at.getTime() - prev.created_at.getTime()) / 86_400_000))) : null)
        : expiryFrom(INVITE_LINK_DEFAULT_EXPIRY_DAYS)
    const maxUses = 'maxUses' in s ? s.maxUses ?? null : prev?.max_uses ?? null
    const domains = s.allowedDomains ?? prev?.allowed_domains ?? []
    const requireApproval = s.requireApproval ?? prev?.require_approval ?? false
    const token = generateLinkToken()
    const [row] = await tx<LinkRow[]>`
      INSERT INTO invite_links (tenant_id, token_hash, token_enc, created_by, expires_at, max_uses, allowed_domains, require_approval)
      VALUES (${args.tenantId}, ${hashInviteToken(token)}, ${encryptSecret(token)}, ${args.actorSub}, ${expiresAt}, ${maxUses}, ${tx.array(domains)}, ${requireApproval})
      RETURNING *`
    return { view: toView(row!), regenerated: !!prev, previousId: prev?.id ?? null }
  })
}

/** Update the live link's settings, keeping the token. Null when there is no link. */
export async function updateInviteLink(db: TenantDb, args: { tenantId: string; settings: InviteLinkSettings }): Promise<InviteLinkView | null> {
  return db.tx(async (tx) => {
    await lockLinkWrites(tx, args.tenantId)
    const [cur] = await tx<LinkRow[]>`SELECT * FROM invite_links WHERE status = 'active' LIMIT 1`
    if (!cur) return null
    const s = args.settings
    const expiresAt = 'expiresInDays' in s ? expiryFrom(s.expiresInDays) : cur.expires_at
    const maxUses = 'maxUses' in s ? s.maxUses ?? null : cur.max_uses
    const domains = s.allowedDomains ?? cur.allowed_domains
    // Turning approval off leaves waiting requests pending. They are not silently admitted or dropped.
    const requireApproval = s.requireApproval ?? cur.require_approval
    const [row] = await tx<LinkRow[]>`
      UPDATE invite_links SET expires_at = ${expiresAt}, max_uses = ${maxUses}, allowed_domains = ${tx.array(domains)},
             require_approval = ${requireApproval}
       WHERE id = ${cur.id} RETURNING *`
    return toView(row!)
  })
}

/** Disable the link, permanently for this token. Returns its id, or null. */
export async function disableInviteLink(db: TenantDb, args: { tenantId: string; actorSub: string }): Promise<string | null> {
  return db.tx(async (tx) => {
    await lockLinkWrites(tx, args.tenantId)
    const rows = await tx<{ id: string }[]>`
      UPDATE invite_links SET status = 'disabled', ended_at = now(), ended_by = ${args.actorSub}
       WHERE status = 'active' RETURNING id`
    return rows[0]?.id ?? null
  })
}

/**
 * Whether SCIM provisioning is on (an unrevoked token exists).
 */
export async function scimProvisioningActive(sql: Sql): Promise<boolean> {
  const [r] = await sql<{ on: boolean }[]>`SELECT EXISTS (SELECT 1 FROM scim_tokens WHERE revoked_at IS NULL) AS on`
  return r?.on === true
}

export function scimManagedError(): Error {
  return Object.assign(
    new Error('this workspace is provisioned by SCIM: its identity provider decides who is a member, so invite links are off'),
    { statusCode: 409, code: 'scim_managed' },
  )
}

/**
 * The live link for a token, or null for any dead link, including while SCIM is on.
 */
export async function findLiveInviteLink(sql: Sql, tenantId: string, token: string): Promise<LinkRow | null> {
  if (!isInviteLinkToken(token) || token.length > 128) return null
  const [row] = await sql<LinkRow[]>`
    SELECT * FROM invite_links
     WHERE token_hash = ${hashInviteToken(token)} AND tenant_id = ${tenantId} AND status = 'active'
       AND NOT EXISTS (SELECT 1 FROM scim_tokens WHERE revoked_at IS NULL)`
  return row && liveness(row) === 'live' ? row : null
}

/** Public landing-page facts about a live link. */
export async function describeInviteLink(sql: Sql, tenantId: string, token: string): Promise<{ allowedDomains: string[]; requireApproval: boolean } | null> {
  const row = await findLiveInviteLink(sql, tenantId, token)
  return row ? { allowedDomains: row.allowed_domains, requireApproval: row.require_approval } : null
}

// These 403 codes concern only the joiner's own account, so they are safe to reveal.
function refuse(code: 'invite_email_unverified' | 'invite_link_domain', message: string): never {
  throw Object.assign(new Error(message), { statusCode: 403, code })
}

/** Count a seat refusal and mail admins, outside the rolled-back join. */
async function recordSeatRefusal(db: TenantDb, tenant: SeatTenant, linkId: string, log?: InviteLog): Promise<void> {
  try {
    await db.tx(async (tx) => {
      const [prev] = await tx<{ last: Date | null }[]>`
        SELECT last_seat_refusal_at AS last FROM invite_links WHERE id = ${linkId} FOR UPDATE`
      await tx`UPDATE invite_links SET seat_refusals = seat_refusals + 1, last_seat_refusal_at = now() WHERE id = ${linkId}`
      const due = !prev?.last || Date.now() - prev.last.getTime() >= SEAT_REFUSAL_MAIL_WINDOW_MS
      if (!due) return
      const { enqueueEmailOutbox } = await import('../email/outbox.js')
      const { INVITE_LINK_SEAT_FULL_ADMIN_CLASS } = await import('../email/seat-overage-classes.js')
      const admins = await tx<{ sub: string }[]>`
        SELECT sub FROM members WHERE tenant_id = ${tenant.id} AND role = 'admin' AND deactivated_at IS NULL`
      await enqueueEmailOutbox(admins.map((a) => ({ tenantId: tenant.id, memberSub: a.sub, class: INVITE_LINK_SEAT_FULL_ADMIN_CLASS })), tx)
    })
  } catch (err) {
    // Recording must not turn the refusal into a 500.
    ;(log ?? console).warn({ err, tenantId: tenant.id, linkId }, 'invite link: could not record a seat refusal')
  }
}

/** Seat the member, count the join and audit, in the caller's transaction. */
async function seatThroughLink(
  tx: Sql, fga: OpenFgaClient, tenant: SeatTenant, link: LinkRow,
  claims: { sub: string; email: string; name: string | null }, identitySource: 'oidc' | 'local',
): Promise<'created' | 'exists'> {
  const seated = await enrolUnderSeatCap(tx, fga, tenant, claims, 'member', 'link', identitySource)
  if (seated === 'created') {
    await tx`UPDATE invite_links SET use_count = use_count + 1 WHERE id = ${link.id}`
    await tx`INSERT INTO invite_link_joins (tenant_id, link_id, sub) VALUES (${tenant.id}, ${link.id}, ${claims.sub})
             ON CONFLICT DO NOTHING`
    const { auditIfEntitled } = await import('../audit/sink.js')
    await auditIfEntitled(tx, tenant, { actor: `user:${claims.sub}`, action: 'invite.link_joined', target: `invite_link:${link.id}` })
  }
  return seated
}

// ── Join requests (approval on) ─────────────────────────────────────────────────────────────────
// A request is filed only after every check a direct join makes, and changes no membership.

/** Thrown after the request is committed, so no session is opened. */
export const INVITE_LINK_PENDING_CODE = 'invite_link_pending'
function pendingSignal(): Error {
  return Object.assign(new Error('the join request was sent to the workspace administrators'), { statusCode: 202, code: INVITE_LINK_PENDING_CODE })
}

/** Expire old requests and drop their password hashes. */
async function lapseExpiredRequests(tx: Sql): Promise<void> {
  await tx`UPDATE invite_link_requests SET status = 'expired', password_hash = NULL
            WHERE status = 'pending' AND expires_at <= now()`
}

/** At most one "requests waiting" mail per link per day. */
async function mailAdminsOfRequest(tx: Sql, tenantId: string, linkId: string): Promise<void> {
  const [due] = await tx<{ id: string }[]>`
    UPDATE invite_links SET last_request_mail_at = now()
     WHERE id = ${linkId}
       AND (last_request_mail_at IS NULL OR last_request_mail_at <= now() - make_interval(secs => ${SEAT_REFUSAL_MAIL_WINDOW_MS / 1000}))
    RETURNING id`
  if (!due) return
  const { enqueueEmailOutbox } = await import('../email/outbox.js')
  const { INVITE_LINK_REQUEST_ADMIN_CLASS } = await import('../email/invite-link-request-classes.js')
  const admins = await tx<{ sub: string }[]>`
    SELECT sub FROM members WHERE tenant_id = ${tenantId} AND role = 'admin' AND deactivated_at IS NULL`
  await enqueueEmailOutbox(admins.map((a) => ({ tenantId, memberSub: a.sub, class: INVITE_LINK_REQUEST_ADMIN_CLASS })), tx)
}

/** File the person's pending request, in the caller's transaction. */
async function fileJoinRequest(
  tx: Sql, tenant: SeatTenant, link: LinkRow,
  r: { sub: string; email: string; name: string | null; source: 'oidc' | 'local'; passwordHash: string | null },
): Promise<void> {
  await lapseExpiredRequests(tx)
  // Asking again (by subject or address) is the same request.
  const inserted = await tx<{ id: string }[]>`
    INSERT INTO invite_link_requests (tenant_id, link_id, sub, email, name, identity_source, password_hash, expires_at)
    VALUES (${tenant.id}, ${link.id}, ${r.sub}, ${r.email}, ${r.name}, ${r.source}, ${r.passwordHash},
            now() + make_interval(days => ${INVITE_LINK_REQUEST_TTL_DAYS}))
    ON CONFLICT DO NOTHING RETURNING id`
  if (!inserted[0]) return
  const { auditIfEntitled } = await import('../audit/sink.js')
  await auditIfEntitled(tx, tenant, { actor: `user:${r.sub}`, action: 'invite.link_requested', target: `invite_link_request:${inserted[0].id}` })
  await mailAdminsOfRequest(tx, tenant.id, link.id)
}

export interface InviteLinkRequestView {
  id: string; email: string; name: string | null; requestedAt: Date; expiresAt: Date
  viaCurrentLink: boolean; lastRefusal: string | null; lastRefusalAt: Date | null
}

/** Pending requests, oldest first, plus the total. */
export async function listInviteLinkRequests(db: TenantDb): Promise<{ requests: InviteLinkRequestView[]; total: number }> {
  return db.tx(async (tx) => {
    await lapseExpiredRequests(tx)
    const rows = await tx<{ id: string; email: string; name: string | null; requested_at: Date; expires_at: Date; current: boolean; last_refusal: string | null; last_refusal_at: Date | null }[]>`
      SELECT r.id, r.email, r.name, r.requested_at, r.expires_at, (l.status = 'active') AS current, r.last_refusal, r.last_refusal_at
        FROM invite_link_requests r JOIN invite_links l ON l.id = r.link_id
       WHERE r.status = 'pending'
       ORDER BY r.requested_at
       LIMIT ${INVITE_LINK_REQUESTS_SHOWN}`
    const [c] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM invite_link_requests WHERE status = 'pending'`
    return {
      requests: rows.map((r) => ({
        id: r.id, email: r.email, name: r.name, requestedAt: r.requested_at, expiresAt: r.expires_at,
        viaCurrentLink: r.current, lastRefusal: r.last_refusal, lastRefusalAt: r.last_refusal_at,
      })),
      total: c?.n ?? 0,
    }
  })
}

/** Pending count, for the members page badge. */
export async function countPendingInviteLinkRequests(sql: Sql): Promise<number> {
  const [c] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM invite_link_requests WHERE status = 'pending' AND expires_at > now()`
  return c?.n ?? 0
}

interface RequestRow {
  id: string; link_id: string; sub: string; email: string; name: string | null; identity_source: 'oidc' | 'local'
  password_hash: string | null; status: string; expires_at: Date
}

export type ApproveRefusal = 'not_found' | 'expired' | 'identifier_taken' | 'address_taken'

/**
 * Approve a request through the shared seat check, never buying a seat: a full workspace throws 402 and
 * the request stays pending. It stays approvable after its link changes. SCIM provisioning refuses it.
 */
export async function approveInviteLinkRequest(
  deps: { db: TenantDb; fga: OpenFgaClient; log?: InviteLog },
  tenant: SeatTenant,
  args: { requestId: string; actorSub: string },
): Promise<{ ok: true; sub: string } | { ok: false; reason: ApproveRefusal }> {
  class Refused extends Error { constructor(readonly reason: ApproveRefusal) { super(reason) } }
  let req: RequestRow | undefined
  try {
    const sub = await deps.db.tx(async (tx) => {
      await lockSeats(tx, tenant.id)
      if (await scimProvisioningActive(tx)) throw scimManagedError()
      ;[req] = await tx<RequestRow[]>`
        SELECT id, link_id, sub, email, name, identity_source, password_hash, status, expires_at
          FROM invite_link_requests WHERE id = ${args.requestId} AND tenant_id = ${tenant.id} AND status = 'pending' FOR UPDATE`
      if (!req) throw new Refused('not_found')
      if (req.expires_at.getTime() <= Date.now()) throw new Refused('expired')
      if (!(await isMember(tx, req.sub))) {
        if (req.identity_source === 'local') {
          const taken = await tx`SELECT 1 FROM local_credentials WHERE identifier = ${req.email}`
          if (taken.length > 0 || !req.password_hash) throw new Refused('identifier_taken')
        }
        const seated = await enrolUnderSeatCap(tx, deps.fga, tenant, { sub: req.sub, email: req.email, name: req.name }, 'member', 'link', req.identity_source)
        if (req.identity_source === 'local') {
          await tx`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
                   VALUES (${tenant.id}, ${req.sub}, ${req.email}, ${req.password_hash})`
        }
        if (seated === 'created') {
          await tx`UPDATE invite_links SET use_count = use_count + 1 WHERE id = ${req.link_id}`
          await tx`INSERT INTO invite_link_joins (tenant_id, link_id, sub) VALUES (${tenant.id}, ${req.link_id}, ${req.sub}) ON CONFLICT DO NOTHING`
        }
      }
      await tx`UPDATE invite_link_requests SET status = 'approved', decided_at = now(), decided_by = ${args.actorSub}, password_hash = NULL
                WHERE id = ${req.id}`
      const { auditIfEntitled } = await import('../audit/sink.js')
      await auditIfEntitled(tx, tenant, { actor: `user:${args.actorSub}`, action: 'invite.link_request_approved', target: `invite_link_request:${req.id}` })
      const { enqueueEmailOutbox } = await import('../email/outbox.js')
      const { INVITE_LINK_REQUEST_APPROVED_CLASS } = await import('../email/invite-link-request-classes.js')
      await enqueueEmailOutbox([{ tenantId: tenant.id, memberSub: req.sub, class: INVITE_LINK_REQUEST_APPROVED_CLASS }], tx)
      return req.sub
    })
    return { ok: true, sub }
  } catch (e) {
    if (e instanceof Refused) {
      if (e.reason === 'expired') await deps.db.sql`UPDATE invite_link_requests SET status = 'expired', password_hash = NULL WHERE id = ${args.requestId} AND status = 'pending'`
      return { ok: false, reason: e.reason }
    }
    if ((e as { code?: string }).code === 'address_taken') return { ok: false, reason: 'address_taken' }
    if ((e as { code?: string }).code === 'seat_limit' && req) {
      // Keep the request pending and record why.
      await deps.db.sql`UPDATE invite_link_requests SET last_refusal = 'seat_limit', last_refusal_at = now()
                         WHERE id = ${req.id} AND status = 'pending'`
    }
    throw e
  }
}

/** Deny a pending request and mail the person. False when none is pending. */
export async function denyInviteLinkRequest(db: TenantDb, tenant: SeatTenant, args: { requestId: string; actorSub: string }): Promise<boolean> {
  return db.tx(async (tx) => {
    const [r] = await tx<{ id: string; sub: string; email: string }[]>`
      UPDATE invite_link_requests SET status = 'denied', decided_at = now(), decided_by = ${args.actorSub}, password_hash = NULL
       WHERE id = ${args.requestId} AND tenant_id = ${tenant.id} AND status = 'pending' AND expires_at > now()
      RETURNING id, sub, email`
    if (!r) return false
    const { auditIfEntitled } = await import('../audit/sink.js')
    await auditIfEntitled(tx, tenant, { actor: `user:${args.actorSub}`, action: 'invite.link_request_denied', target: `invite_link_request:${r.id}` })
    // Not a member, so the mail names its recipient address.
    const { enqueueEmailOutbox } = await import('../email/outbox.js')
    const { INVITE_LINK_REQUEST_DENIED_CLASS } = await import('../email/invite-link-request-classes.js')
    await enqueueEmailOutbox([{ tenantId: tenant.id, memberSub: r.sub, class: INVITE_LINK_REQUEST_DENIED_CLASS, toAddress: r.email }], tx)
    return true
  })
}

/**
 * Join through a link after federated sign-in. `true` = member, `false` = dead link. Throws 402
 * `seat_limit` and 403 `invite_email_unverified` / `invite_link_domain`.
 */
export async function acceptInviteLink(
  deps: { db: TenantDb; fga: OpenFgaClient; log?: InviteLog },
  tenant: SeatTenant,
  token: string,
  claims: { sub: string; email?: string | null; name?: string | null; emailVerified?: boolean | null },
): Promise<boolean> {
  let linkId: string | null = null
  let outcome: boolean | 'pending'
  try {
    outcome = await deps.db.tx(async (tx): Promise<boolean | 'pending'> => {
      await lockSeats(tx, tenant.id)
      const link = await findLiveInviteLink(tx, tenant.id, token)
      if (!link) return false
      linkId = link.id
      // Existing members change nothing.
      if (await isMember(tx, claims.sub)) return true
      // An unverified address could admit a stranger under someone else's name.
      if (claims.emailVerified !== true) refuse('invite_email_unverified', 'the identity provider did not confirm this address is verified')
      if (!linkDomainAllows(link.allowed_domains, claims.email)) {
        refuse('invite_link_domain', 'this invite link only admits addresses at the domains the administrator listed')
      }
      if (link.require_approval) {
        await fileJoinRequest(tx, tenant, link, { sub: claims.sub, email: (claims.email ?? '').trim(), name: claims.name ?? null, source: 'oidc', passwordHash: null })
        return 'pending'
      }
      try {
        await seatThroughLink(tx, deps.fga, tenant, link, { sub: claims.sub, email: (claims.email ?? '').trim(), name: claims.name ?? null }, 'oidc')
      } catch (e) {
        if ((e as { code?: string }).code === 'address_taken') throw new InviteRefused(link.id, 'address_taken')
        throw e
      }
      return true
    })
  } catch (e) {
    if (e instanceof InviteRefused) { reportRefusal(deps.log, tenant.id, e); return false }
    if ((e as { code?: string }).code === 'seat_limit' && linkId) await recordSeatRefusal(deps.db, tenant, linkId, deps.log)
    throw e
  }
  // Signal only after commit.
  if (outcome === 'pending') throw pendingSignal()
  return outcome
}

// ── Password sign-up ────────────────────────────────────────────────────────────────────────────
// The typed address is proven by a mailed code, keyed per link and address so one person's wrong
// guesses cannot lock out others. Without mail there is no password join through a link.

/** Code store key for one (link, address) pair. */
function proofKey(linkTokenHash: string, email: string): string {
  return createHash('sha256').update(`link:${linkTokenHash}:${email}`).digest('hex')
}

/** Normalize a typed address. Returns null if invalid. */
export function typedLinkAddress(raw: unknown): string | null {
  const email = String(raw ?? '').trim().toLowerCase()
  if (!email || email.length > 254) return null
  return emailDomain(email) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null
}

/**
 * Mint a code for a typed address, refusing dead links, disallowed domains and exhausted send budgets.
 */
export async function requestInviteLinkCode(
  deps: { db: TenantDb; valkey: IORedis },
  tenant: { id: string },
  token: string,
  rawEmail: unknown,
): Promise<{ ok: true; code: string; email: string } | { ok: false; reason: 'not_available' | 'invalid_email' | 'domain' | 'rate_limited' | 'locked' }> {
  const link = await findLiveInviteLink(deps.db.sql, tenant.id, token)
  if (!link) return { ok: false, reason: 'not_available' }
  const email = typedLinkAddress(rawEmail)
  if (!email) return { ok: false, reason: 'invalid_email' }
  if (!linkDomainAllows(link.allowed_domains, email)) return { ok: false, reason: 'domain' }
  const perLink = `rl:invite-link:code:${tenant.id}:${link.token_hash}`
  const res = await deps.valkey.multi().set(perLink, '0', 'EX', 3600, 'NX').incr(perLink).exec()
  if (Number(res?.[1]?.[1]) > INVITE_LINK_CODE_SENDS_PER_HOUR) return { ok: false, reason: 'rate_limited' }
  const minted = await mintInviteAddressCode(deps.valkey, tenant.id, proofKey(link.token_hash, email))
  if (!minted.ok) return { ok: false, reason: minted.reason }
  return { ok: true, code: minted.code, email }
}

export type LinkPasswordRefusal = 'verification_required' | 'invalid_code' | 'code_locked' | 'invalid_email' | 'domain' | 'identifier_taken'

/**
 * Join through the link with a password, in one transaction. `{ ok: false }` without a reason means a
 * dead link.
 */
export async function acceptLocalInviteLink(
  deps: { db: TenantDb; fga: OpenFgaClient; log?: InviteLog; valkey?: IORedis },
  tenant: SeatTenant,
  args: { token: string; email: unknown; password: string; displayName?: string; code?: string | null },
): Promise<{ ok: true; sub: string; pending?: false } | { ok: true; pending: true } | { ok: false; reason?: LinkPasswordRefusal }> {
  const { localLoginEnabled } = await import('./login-methods.js')
  if (!(await localLoginEnabled(deps.db))) return { ok: false }
  const { resolveSsoStance } = await import('./sso-stance.js')
  if ((await resolveSsoStance(deps.db, tenant)).biting) return { ok: false }
  const email = typedLinkAddress(args.email)
  if (!email) return { ok: false, reason: 'invalid_email' }
  const { validatePasswordPolicy } = await import('./password-policy.js')
  if (!validatePasswordPolicy(args.password)) {
    throw Object.assign(new Error('password does not meet the policy'), { statusCode: 400, code: 'weak_password' })
  }
  const { checkPasswordBlocklist } = await import('./password-blocklist.js')
  if ((await checkPasswordBlocklist(args.password, { log: deps.log })) !== 'ok') {
    throw Object.assign(new Error('password appears in a blocklist'), { statusCode: 400, code: 'breached_password' })
  }
  const { hashPassword } = await import('./password-hash.js')
  const passwordHash = await hashPassword(args.password) // slow KDF, outside the transaction
  const { randomUUID } = await import('node:crypto')
  const sub = `wlocal_${randomUUID()}`
  let provedKey: string | null = null
  let linkId: string | null = null
  let pending = false

  class Refused extends Error { constructor(readonly reason: LinkPasswordRefusal) { super(reason) } }
  try {
    await deps.db.tx(async (tx) => {
      await lockSeats(tx, tenant.id)
      const link = await findLiveInviteLink(tx, tenant.id, args.token)
      if (!link) throw new InviteRefused('', 'dead_link')
      linkId = link.id
      if (!linkDomainAllows(link.allowed_domains, email)) throw new Refused('domain')
      // Prove the address before looking at who holds it.
      const key = proofKey(link.token_hash, email)
      const verdict = await checkInviteAddressCode(deps.valkey, tenant.id, key, args.code)
      if (verdict !== 'ok') throw new Refused(verdict === 'missing' ? 'verification_required' : verdict === 'locked' ? 'code_locked' : 'invalid_code')
      provedKey = key
      // The mailbox is proven, so revealing this concerns only their own account.
      const taken = await tx`SELECT 1 FROM local_credentials WHERE identifier = ${email}`
      if (taken.length > 0) throw new Refused('identifier_taken')
      const name = args.displayName?.trim() ? args.displayName.trim() : null
      if (link.require_approval) {
        // The password waits hashed in the request until approval.
        await fileJoinRequest(tx, tenant, link, { sub, email, name, source: 'local', passwordHash })
        pending = true
        return
      }
      try {
        await seatThroughLink(tx, deps.fga, tenant, link, { sub, email, name }, 'local')
      } catch (e) {
        if ((e as { code?: string }).code === 'address_taken') throw new Refused('identifier_taken')
        throw e
      }
      await tx`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
               VALUES (${tenant.id}, ${sub}, ${email}, ${passwordHash})`
    })
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.reason }
    if (e instanceof InviteRefused) return { ok: false }
    if ((e as { code?: string }).code === 'seat_limit' && linkId) await recordSeatRefusal(deps.db, tenant, linkId, deps.log)
    throw e
  }
  if (provedKey) await spendInviteAddressCode(deps.valkey, tenant.id, provedKey)
  if (pending) return { ok: true, pending: true }
  return { ok: true, sub }
}
