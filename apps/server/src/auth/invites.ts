// Tenant invites. Like every membership grant: database writes first, FGA last, and a throw rolls
// everything back, so a member never exists without its FGA grant or vice versa.
// Tokens are random 256-bit, sent only in the link, stored as SHA-256, tenant- and role-bound,
// short-lived, single-use and revocable.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Sql } from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import type IORedis from 'ioredis'
import { writeTuples } from '@wikistead/authz'
import { resolveEntitlements, resolveSeatLimit } from '@wikistead/entitlements'
import { emit } from '@wikistead/events'
import type { TenantDb } from '../db/index.js'
import { inviteAddressProofMode, checkInviteAddressCode, mintInviteAddressCode, spendInviteAddressCode } from './invite-address-proof.js'
import { reconcilePendingScimRemovalsIfRegistered } from './scim-reconcile-seam.js'

// What seat enforcement needs about a tenant. `seatQuantity` is required so that a partial object fails
// type-checking instead of capping a paying tenant at one seat.
export interface SeatTenant { id: string; plan: string; seatQuantity: number | null }

// Seats are charged at acceptance by a registered hook that raises the seat count by the one a
// join is about to consume. It is used only for emailed invites on `pro`, and runs outside the
// acceptance transaction so a rollback cannot strand a purchase: the transaction throws
// `SeatRaiseNeeded`, the seat is bought, and acceptance reruns with the confirmed quantity. It
// asks for an absolute minimum, so a retry never buys twice. A seat bought for an acceptance that
// then fails is kept as free room, since lowering it could race another join. A failed purchase is
// 402 `seat_purchase_failed`, distinct from `seat_limit`.
export type SeatRaiseHook = (args: { tenantId: string; actorSub: string; inviteId: string; minQuantity: number }) => Promise<{ ok: true; quantity: number } | { ok: false }>
let _seatRaiseHook: SeatRaiseHook | null = null
export function registerSeatRaiseHook(fn: SeatRaiseHook): void { _seatRaiseHook = fn }
// Test-only.
export function resetSeatRaiseHookForTests(): void { _seatRaiseHook = null }

// Thrown inside the acceptance transaction so it rolls back before the seat is bought outside it.
class SeatRaiseNeeded extends Error {
  constructor(readonly inviteId: string, readonly minQuantity: number) {
    super('a paid seat must be bought before this member can join')
  }
}
// Another member may take the bought seat first, so the retries are bounded.
const SEAT_RAISE_ATTEMPTS = 3

/**
 * Run one acceptance transaction, buying a seat outside it and retrying on `SeatRaiseNeeded`.
 * `failed` identifies non-throwing failures so a failure after a purchase is logged.
 */
async function acceptWithSeatRaise<T>(
  tenantId: string, actorSub: string, log: InviteLog | undefined,
  failed: (v: T) => boolean,
  run: (confirmedSeats: number | undefined) => Promise<T>,
): Promise<T> {
  let confirmedSeats: number | undefined
  const reportRaisedButFailed = () => {
    if (confirmedSeats !== undefined) {
      ;(log ?? console).warn({ tenantId, confirmedSeats }, 'invite seat raised, acceptance failed; the seat stays as room for the next join')
    }
  }
  for (let attempt = 1; ; attempt++) {
    let result: T
    try {
      result = await run(confirmedSeats)
    } catch (e) {
      if (!(e instanceof SeatRaiseNeeded)) { reportRaisedButFailed(); throw e }
      if (!_seatRaiseHook || attempt >= SEAT_RAISE_ATTEMPTS) {
        reportRaisedButFailed()
        throw Object.assign(new Error('seat limit reached'), { statusCode: 402, code: 'seat_limit' })
      }
      const raised = await _seatRaiseHook({ tenantId, actorSub, inviteId: e.inviteId, minQuantity: e.minQuantity })
      if (!raised.ok) {
        throw Object.assign(
          new Error('adding this member would raise the paid seat count, and the charge for it failed'),
          { statusCode: 402, code: 'seat_purchase_failed' },
        )
      }
      confirmedSeats = raised.quantity
      continue
    }
    if (failed(result)) reportRaisedButFailed()
    return result
  }
}

// Fixed invite lifetime.
const INVITE_TTL_MS = 7 * 24 * 3600 * 1000

export type InviteRole = 'admin' | 'member'

function generateToken(): string {
  return `inv_${randomBytes(32).toString('base64url')}`
}

// The accept path looks the row up by the same hash the create path stored.
export function hashInviteToken(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex')
}

function memberTuples(tenantId: string, sub: string, role: InviteRole) {
  const tuples = [{ user: `user:${sub}`, relation: 'member', object: `tenant:${tenantId}` }]
  if (role === 'admin') tuples.push({ user: `user:${sub}`, relation: 'admin', object: `tenant:${tenantId}` })
  return tuples
}

// The single definition of the billable seat count: one seat per member row. Guests have no member
// row, so they are never counted, and removing a member frees the seat at once.
export async function billableMemberCount(sql: Sql): Promise<number> {
  // SCIM-deprovisioned members release their seat. Downgrade-frozen members stay billable.
  const [{ n }] = await sql<[{ n: string }]>`
    SELECT count(*)::text AS n FROM members WHERE deactivation_reason IS DISTINCT FROM 'scim'`
  return Number(n)
}

// An existing member re-accepting an invite consumes no new seat.
export async function isMember(sql: Sql, sub: string): Promise<boolean> {
  const rows = await sql<{ one: number }[]>`SELECT 1 AS one FROM members WHERE sub = ${sub} LIMIT 1`
  return rows.length > 0
}

// Billable members plus pending invites. Only drives the issue-time warning. Acceptance enforces the cap.
async function seatsReservable(sql: Sql): Promise<number> {
  const pending = await sql<[{ n: string }]>`
    SELECT count(*)::text AS n FROM invites WHERE status = 'pending' AND expires_at > now()
  `
  return (await billableMemberCount(sql)) + Number(pending[0]!.n)
}

// Serializes seat decisions per tenant until the transaction ends, so concurrent accepts cannot both
// take the last seat.
export async function lockSeats(sql: Sql, tenantId: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtext(${'seats:' + tenantId})::bigint)`
}

/**
 * Whether this address already belongs to a member. Both invite issue and acceptance use it, so they
 * compare addresses the same way.
 */
export async function memberWithEmail(sql: Sql, tenantId: string, email: string | null | undefined): Promise<boolean> {
  const wanted = (email ?? '').trim().toLowerCase()
  if (!wanted) return false
  const [hit] = await sql<{ sub: string }[]>`
    SELECT sub FROM members WHERE tenant_id = ${tenantId} AND lower(email) = ${wanted} LIMIT 1`
  return !!hit
}

// Create an invite (the route checks tenant admin). The seat cap is enforced at acceptance, so this only
// returns `seatWarning`. Returns the plaintext token and stores only its hash.
export async function createInvite(
  db: TenantDb,
  args: {
    tenantId: string; plan: string; seatQuantity: number | null; invitedBy: string; email: string | null; role: InviteRole; roleId?: string | null
    // 'local' invites set a password at acceptance. They are refused at issue time when they cannot
    // work (no address, or password sign-in off), while the admin can still act.
    kind?: 'oidc' | 'local'
    // Set only by the operator CLI, never from request data. Lets a password recovery invite pass the
    // tenant's SSO requirement without changing the tenant's setting.
    operatorOverride?: boolean
  },
): Promise<{ id: string; token: string; expiresAt: Date; seatWarning: boolean }> {
  const maxSeats = resolveSeatLimit(args)
  const seatWarning = isFinite(maxSeats) && (await seatsReservable(db.sql)) >= maxSeats
  // Only a tenant-scope custom role can be carried, refused at issue time.
  if (args.roleId) {
    const [role] = await db.sql<{ id: string; scope: string }[]>`SELECT id, scope FROM roles WHERE id = ${args.roleId}`
    if (!role) throw Object.assign(new Error('not found'), { statusCode: 404 })
    if (role.scope !== 'tenant') {
      throw Object.assign(new Error('an invite can only carry a tenant-scope role'), { statusCode: 400 })
    }
  }
  const kind = args.kind ?? 'oidc'
  if (kind === 'local') {
    if (!args.email) {
      // A distinct code so the UI can explain the reason.
      throw Object.assign(new Error('a password invite needs an email address — it becomes the sign-in name'), { statusCode: 400, code: 'invite_email_required' })
    }
    const { localLoginEnabled } = await import('./login-methods.js')
    if (!(await localLoginEnabled(db))) {
      throw Object.assign(new Error('password sign-in is off for this tenant — turn it on before inviting with a password'), { statusCode: 400, code: 'local_login_disabled' })
    }
    // While SSO is required, a new member cannot arrive by password. Admins get an explicit refusal.
    const { resolveSsoStance } = await import('./sso-stance.js')
    if (!args.operatorOverride && (await resolveSsoStance(db, { plan: args.plan })).biting) {
      throw Object.assign(new Error('SSO is required for this tenant — a new member cannot be invited with a password while it is on'), { statusCode: 400, code: 'sso_required' })
    }
    // A password invite always creates a new identity, so inviting an existing member would give one
    // person two accounts and two seats. Addresses compare case-insensitively.
    if (await memberWithEmail(db.sql, args.tenantId, args.email)) {
      throw Object.assign(
        new Error('that address already belongs to a member of this tenant — an invite would create a second account for them'),
        { statusCode: 400, code: 'already_member' },
      )
    }
  }
  const token = generateToken()
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS)
  const [row] = await db.sql<[{ id: string }]>`
    INSERT INTO invites (tenant_id, token_hash, email, role, invited_by, expires_at, role_id, kind, operator_issued)
    VALUES (${args.tenantId}, ${hashInviteToken(token)}, ${args.email}, ${args.role}, ${args.invitedBy}, ${expiresAt}, ${args.roleId ?? null}, ${kind}, ${args.operatorOverride === true})
    RETURNING id
  `
  return { id: row.id, token, expiresAt, seatWarning }
}

/**
 * Give a pending invite a fresh link, or null if there is none. Only the token hash is stored, so the
 * old link cannot be shown again and stops working. The row (role, kind, inviter, seat) is kept and the
 * expiry restarts.
 */
export async function reissueInvite(
  db: { sql: Sql },
  id: string,
): Promise<{ token: string; email: string | null; expiresAt: Date } | null> {
  const token = generateToken()
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS)
  const [row] = await db.sql<[{ email: string | null }?]>`
    UPDATE invites SET token_hash = ${hashInviteToken(token)}, expires_at = ${expiresAt}
     WHERE id = ${id} AND status = 'pending'
    RETURNING email`
  return row ? { token, email: row.email, expiresAt } : null
}

/**
 * The per-connection `trust_email` opt-in: supplies a missing `email_verified` (an explicit `false`
 * wins). Applied only to invite acceptance, never to domain auto-enrolment.
 */
export function withInviteEmailTrust<C extends { email?: string | null; emailVerified?: boolean | null }>(claims: C, trustEmail: boolean): C {
  if (!trustEmail || claims.emailVerified === true || claims.emailVerified === false || !(claims.email ?? '').trim()) return claims
  return { ...claims, emailVerified: true }
}

// A refusal after the invite was flipped to `accepted` is thrown, so the transaction rolls the flip
// back. Returning would commit an accepted invite with no member, which cannot be resent or revoked.
export class InviteRefused extends Error {
  readonly code = 'invite_refused' as const
  constructor(readonly inviteId: string, readonly reason: string) {
    super(`invite acceptance refused: ${reason}`)
  }
}

// A log line (not an audit row, which some plans lack). It names the invite and reason, never the
// address or the claimant.
export interface InviteLog { warn: (obj: Record<string, unknown>, msg: string) => void }
export function reportRefusal(log: InviteLog | undefined, tenantId: string, e: InviteRefused): void {
  ;(log ?? console).warn(
    { tenantId, inviteId: e.inviteId, reason: e.reason },
    'invite acceptance refused after the token was proven; the invite stays pending',
  )
}

// The address code was missing or wrong. Thrown so the flip rolls back, but answered with a specific
// reason since the token is good. `code_locked` needs a reissue. `mail_unavailable` means a code is
// required but cannot be mailed.
export type AddressProofRefusal = 'verification_required' | 'invalid_code' | 'code_locked' | 'mail_unavailable'
class AddressProofRefused extends Error {
  constructor(readonly reason: AddressProofRefusal) {
    super(`invite acceptance needs the address code: ${reason}`)
  }
}

// Turn an identity into a member. Returns false for an unknown, expired, consumed, revoked or
// other-tenant token, all indistinguishably. Throws 402 `seat_limit` only when a new seat would exceed
// the cap. The check is atomic under the seat lock, and an existing member consumes no seat.
// The invite flip and member insert share a transaction, with FGA written last.
export async function acceptInvite(
  // `valkey` is only forwarded to the SCIM reconcile hook.
  deps: { db: TenantDb; fga: OpenFgaClient; log?: InviteLog; valkey?: IORedis },
  tenant: SeatTenant,
  token: string,
  claims: { sub: string; email?: string | null; name?: string | null; emailVerified?: boolean | null },
  // Only for callers that validated the raw sub and namespaced it themselves. Never from request data.
  opts?: { subMintedInternally?: boolean },
): Promise<boolean> {
  // Any invite may be accepted through sign-in. The address rule below protects emailed invites
  // whatever their `kind`. An externally supplied sub with a reserved prefix is refused like an unknown invite.
  if (!opts?.subMintedInternally) {
    const { externalSubViolation } = await import('./reserved-subs.js')
    if (externalSubViolation(claims.sub)) return false
  }
  // Workspace invite links share this entry point but have their own rules and never buy a seat.
  const { isInviteLinkToken, acceptInviteLink } = await import('./invite-links.js')
  if (isInviteLinkToken(token)) return acceptInviteLink(deps, tenant, token, claims)
  let accepted: boolean
  let acceptedRole: InviteRole | null = null
  try {
    accepted = await acceptWithSeatRaise(tenant.id, claims.sub, deps.log, (ok: boolean) => !ok, (confirmedSeats) => deps.db.tx(async (tx) => {
    // Atomic cap check for the rest of the transaction.
    await lockSeats(tx, tenant.id)

    // Single-use: exactly one concurrent caller can flip a pending, unexpired invite of this tenant.
    // `invited_by` is the audit actor for the role grant, so it must not be the accepting member.
    const flipped = await tx<{ id: string; role: InviteRole; role_id: string | null; invited_by: string; email: string | null }[]>`
      UPDATE invites
         SET status = 'accepted', accepted_sub = ${claims.sub}, accepted_at = now()
       WHERE token_hash = ${hashInviteToken(token)}
         AND tenant_id  = ${tenant.id}
         AND status     = 'pending'
         AND expires_at > now()
      RETURNING id, role, role_id, invited_by, email
    `
    if (flipped.length === 0) return false
    // An emailed invite is accepted only by an identity holding that address, so a forwarded link
    // cannot seat someone else. Only `email_verified === true` counts: an IdP that omits the claim may
    // let users type any address (OIDC Core §5.1 makes it optional). Thrown so the invite stays usable.
    const invitedAddress = (flipped[0]!.email ?? '').trim().toLowerCase()
    if (invitedAddress) {
      const presented = (claims.email ?? '').trim().toLowerCase()
      if (presented !== invitedAddress) {
        throw Object.assign(
          new Error('this invitation was sent to a different address — sign in with the account that owns it'),
          { statusCode: 403, code: 'invite_email_mismatch' },
        )
      }
      // Right address but unverified: its own code, so the user learns what is actually wrong.
      if (claims.emailVerified !== true) {
        throw Object.assign(
          new Error('the identity provider did not confirm this address is verified'),
          { statusCode: 403, code: 'invite_email_unverified' },
        )
      }
    }
    // The shared seat check: idempotent, cap-checked, member insert then FGA.
    let seated: 'created' | 'exists'
    try {
      seated = await enrolUnderSeatCap(tx, deps.fga, tenant, claims, flipped[0]!.role, 'invite', 'oidc', { inviteId: flipped[0]!.id, confirmedSeats })
    } catch (e) {
      // Answer an address collision like a dead link, so the token holder learns nothing about who
      // owns the address. Thrown so the flip rolls back.
      if ((e as { code?: string }).code === 'address_taken') throw new InviteRefused(flipped[0]!.id, 'address_taken')
      throw e
    }
    await applyInviteRole(tx, deps.fga, tenant, claims.sub, flipped[0]!, seated)
    acceptedRole = flipped[0]!.role
    return true
    }))
  } catch (e) {
    if (!(e instanceof InviteRefused)) throw e
    reportRefusal(deps.log, tenant.id, e)
    return false
  }
  // An admin-role acceptance can unblock a pending SCIM removal.
  if (accepted && acceptedRole === 'admin') await reconcilePendingScimRemovalsIfRegistered(deps, tenant)
  return accepted
}

// Accept a password invite. One transaction consumes the invite, mints a `wlocal_` sub (never taken
// from the request), seats the member and writes the credential.
// If password sign-in is now off, answer like a consumed link so nothing is revealed about the tenant.
export async function acceptLocalInvite(
  deps: { db: TenantDb; fga: OpenFgaClient; log?: InviteLog; valkey?: IORedis },
  tenant: SeatTenant,
  token: string,
  password: string,
  // Display name, since no IdP supplies one. Optional so an older client can still accept a real invite.
  displayName?: string,
  // The mailed one-time code for an emailed invite. `mailDeliverable` defaults to true, so an
  // unspecified caller is held to the proof.
  proof?: { code?: string | null; mailDeliverable?: boolean },
): Promise<{ ok: true; sub: string; operatorIssued: boolean } | { ok: false; reason?: AddressProofRefusal }> {
  const { localLoginEnabled } = await import('./login-methods.js')
  if (!(await localLoginEnabled(deps.db))) return { ok: false }
  // While SSO is required, a local invite answers as a dead link. The exception is an operator-issued
  // invite, marked on the row itself so it applies to that one link only.
  const { resolveSsoStance } = await import('./sso-stance.js')
  const [operatorRow] = await deps.db.sql<{ operator_issued: boolean }[]>`
    SELECT operator_issued FROM invites WHERE token_hash = ${hashInviteToken(token)} AND status = 'pending' LIMIT 1`
  if (operatorRow?.operator_issued !== true && (await resolveSsoStance(deps.db, tenant)).biting) return { ok: false }
  const { hashPassword } = await import('./password-hash.js')
  const { validatePasswordPolicy } = await import('./password-policy.js')
  if (!validatePasswordPolicy(password)) {
    throw Object.assign(new Error('password does not meet the policy'), { statusCode: 400, code: 'weak_password' })
  }
  const { checkPasswordBlocklist } = await import('./password-blocklist.js')
  if ((await checkPasswordBlocklist(password, { log: deps.log })) !== 'ok') {
    throw Object.assign(new Error('password appears in a blocklist'), { statusCode: 400, code: 'breached_password' })
  }
  // Hash outside the transaction so the slow KDF does not hold a database connection.
  const passwordHash = await hashPassword(password)
  const sub = `wlocal_${randomUUID()}`
  let acceptedRole: InviteRole | null = null
  let provedTokenHash: string | null = null

  try {
    const result = await acceptWithSeatRaise(tenant.id, sub, deps.log, (r: { ok: boolean }) => !r.ok, (confirmedSeats) => deps.db.tx(async (tx) => {
    await lockSeats(tx, tenant.id)
    const flipped = await tx<{ id: string; role: InviteRole; role_id: string | null; invited_by: string; email: string | null; operator_issued: boolean }[]>`
      UPDATE invites
         SET status = 'accepted', accepted_sub = ${sub}, accepted_at = now()
       WHERE token_hash = ${hashInviteToken(token)}
         AND tenant_id  = ${tenant.id}
         AND status     = 'pending'
         AND expires_at > now()
      RETURNING id, role, role_id, invited_by, email, operator_issued
    `
    // The invited address becomes the sign-in name, so holding the link is not enough. A mailed code
    // proves the address below.
    if (flipped.length === 0) return { ok: false as const }
    const invite = flipped[0]!
    // Refuse by throwing from here on, because returning would commit the flip.
    const refuse = (reason: string): never => { throw new InviteRefused(invite.id, reason) }
    const identifier = (invite.email ?? '').trim().toLowerCase()
    if (!identifier) refuse('no_identifier') // unreachable due to the CHECK constraint
    // Prove the address before anything that looks at who holds it, so a link holder without mailbox
    // access learns nothing and cannot squat the sign-in name.
    const proofMode = inviteAddressProofMode({ email: invite.email, operatorIssued: invite.operator_issued }, proof?.mailDeliverable ?? true)
    if (proofMode === 'unavailable') throw new AddressProofRefused('mail_unavailable')
    if (proofMode === 'code') {
      const verdict = await checkInviteAddressCode(deps.valkey, tenant.id, hashInviteToken(token), proof?.code)
      if (verdict !== 'ok') {
        throw new AddressProofRefused(verdict === 'missing' ? 'verification_required' : verdict === 'locked' ? 'code_locked' : 'invalid_code')
      }
      provedTokenHash = hashInviteToken(token)
    }
    // Same normalization as the account screen: trimmed, empty means absent.
    const claims = { sub, email: identifier, name: displayName?.trim() ? displayName.trim() : null }
    // Check the identifier before any FGA write: FGA does not roll back with a UNIQUE violation.
    const taken = await tx`SELECT 1 FROM local_credentials WHERE identifier = ${identifier}`
    if (taken.length > 0) refuse('identifier_taken')
    // The address may have joined by another route since the invite was issued.
    if (await memberWithEmail(tx, tenant.id, identifier)) refuse('address_taken')
    // The seat check re-checks the address, so answer it the same way.
    try {
      await enrolUnderSeatCap(tx, deps.fga, tenant, claims, invite.role, 'invite', 'local', { inviteId: invite.id, confirmedSeats })
    } catch (e) {
      if ((e as { code?: string }).code === 'address_taken') refuse('address_taken')
      throw e
    }
    await tx`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
             VALUES (${tenant.id}, ${sub}, ${identifier}, ${passwordHash})`
    await applyInviteRole(tx, deps.fga, tenant, sub, invite, 'created')
    acceptedRole = invite.role
    // Operator invites also skip the second-factor requirement, so the recovery route stays usable.
    return { ok: true as const, sub, operatorIssued: operatorRow?.operator_issued === true }
    }))
    // As in acceptInvite.
    if (acceptedRole === 'admin') await reconcilePendingScimRemovalsIfRegistered(deps, tenant)
    if (result.ok && provedTokenHash) await spendInviteAddressCode(deps.valkey, tenant.id, provedTokenHash)
    return result
  } catch (e) {
    if (e instanceof AddressProofRefused) return { ok: false as const, reason: e.reason }
    if (!(e instanceof InviteRefused)) throw e
    reportRefusal(deps.log, tenant.id, e)
    return { ok: false as const }
  }
}

/**
 * First step of the code flow: check the invite and mint a code for the caller to mail.
 * `not_required` means the screen skips the step.
 */
export async function requestInviteAddressCode(
  deps: { db: TenantDb; valkey: IORedis },
  tenant: { id: string; plan: string },
  token: string,
  mailDeliverable: boolean,
): Promise<{ ok: true; code: string; email: string } | { ok: false; reason: 'not_available' | 'not_required' | 'rate_limited' | 'locked' | 'mail_unavailable' }> {
  const tokenHash = hashInviteToken(token)
  const [row] = await deps.db.sql<{ id: string; email: string | null; operator_issued: boolean }[]>`
    SELECT id, email, operator_issued FROM invites
     WHERE token_hash = ${tokenHash} AND tenant_id = ${tenant.id} AND status = 'pending' AND expires_at > now()`
  if (!row) return { ok: false, reason: 'not_available' }
  const doors = await resolveInviteDoors(deps.db, tenant, { email: row.email, operatorIssued: row.operator_issued })
  if (!doors.password) return { ok: false, reason: 'not_available' }
  const mode = inviteAddressProofMode({ email: row.email, operatorIssued: row.operator_issued }, mailDeliverable)
  if (mode === 'none') return { ok: false, reason: 'not_required' }
  if (mode === 'unavailable') return { ok: false, reason: 'mail_unavailable' }
  const minted = await mintInviteAddressCode(deps.valkey, tenant.id, tokenHash)
  if (!minted.ok) return { ok: false, reason: minted.reason }
  return { ok: true, code: minted.code, email: (row.email ?? '').trim().toLowerCase() }
}

// Apply the invite's role in the transaction that seated the member. It adds to the tier, only for new
// members. If the `customRoles` entitlement is gone, the member joins without it and the drop is audited.
async function applyInviteRole(
  tx: Sql, fga: OpenFgaClient, tenant: { id: string; plan: string }, sub: string,
  invite: { role_id: string | null; invited_by: string }, seated: 'created' | 'exists',
): Promise<void> {
  if (!invite.role_id || seated !== 'created') return
  const { assignRoleWithinTx } = await import('../routes/roles.js')
  const { auditIfEntitled } = await import('../audit/sink.js')
  const [role] = await tx<{ id: string; capabilities: string[]; scope: string }[]>`
    SELECT id, capabilities, scope FROM roles WHERE id = ${invite.role_id}`
  // The role may have been deleted or changed scope since issue.
  const entitled = resolveEntitlements(tenant.plan).customRoles
  if (!role || role.scope !== 'tenant' || !entitled) {
    await auditIfEntitled(tx, tenant, {
      actor: `user:${invite.invited_by}`, action: 'invite.role_dropped',
      target: invite.role_id ? `role:${invite.role_id}` : `member:${sub}`,
    }).catch(() => {})
    return
  }
  await assignRoleWithinTx(tx, fga, {
    tenant, roleId: role.id, capabilities: role.capabilities as never[],
    resourceType: 'tenant', resourceId: tenant.id, principal: `user:${sub}`,
    actorSub: invite.invited_by, origin: 'invite', onDuplicate: 'ignore',
  })
}

// The seat check shared by every path that creates a member. Callers hold lockSeats (re-acquiring is
// harmless). Idempotent for existing members. Throws 402 `seat_limit` over the cap. FGA is written last.
// Throws 409 `address_taken` if another member has the address. It deliberately ignores
// `email_verified`: a tenant's IdP can assert that, and could then absorb a password member's seat.
export async function enrolUnderSeatCap(
  tx: Sql,
  fga: OpenFgaClient,
  tenant: SeatTenant,
  claims: { sub: string; email?: string | null; name?: string | null },
  role: InviteRole,
  // 'link' never passes `seatRaise`, so a link never buys a seat.
  via: 'invite' | 'auto' | 'link',
  // 'local' members may edit their display name. An OIDC name is overwritten by the IdP at each login.
  identitySource: 'oidc' | 'local' = 'oidc',
  // Lets an invite buy a seat, and carries the confirmed quantity on the retry.
  seatRaise?: { inviteId: string; confirmedSeats?: number },
): Promise<'created' | 'exists'> {
  await lockSeats(tx, tenant.id)
  if (await isMember(tx, claims.sub)) return 'exists'
  // A seat requires an address, or the same person could later take a second seat.
  if (!(claims.email ?? '').trim()) {
    throw Object.assign(
      new Error("this identity provider did not release an email address, and every member needs one — configure the connection to release the `email` claim, or invite this person with a password instead"),
      { statusCode: 409, code: 'email_required' },
    )
  }
  if (await memberWithEmail(tx, tenant.id, claims.email)) {
    throw Object.assign(new Error('that address already belongs to a member of this tenant'), { statusCode: 409, code: 'address_taken' })
  }
  // A confirmed purchase counts before the webhook updates the cached `seatQuantity`.
  const maxSeats = Math.max(resolveSeatLimit(tenant), seatRaise?.confirmedSeats ?? 0)
  if (isFinite(maxSeats)) {
    const billable = await billableMemberCount(tx)
    if (billable >= maxSeats) {
      // Buy outside this transaction (see `SeatRaiseHook`), then retry.
      if (via === 'invite' && tenant.plan === 'pro' && _seatRaiseHook && seatRaise) throw new SeatRaiseNeeded(seatRaise.inviteId, billable + 1)
      throw Object.assign(new Error('seat limit reached'), { statusCode: 402, code: 'seat_limit' })
    }
  }
  await tx`
    INSERT INTO members (tenant_id, sub, email, display_name, role, identity_source)
    VALUES (${tenant.id}, ${claims.sub}, ${claims.email ?? null}, ${claims.name ?? null}, ${role}, ${identitySource})
    ON CONFLICT (tenant_id, sub) DO NOTHING
  `
  await writeTuples(fga, memberTuples(tenant.id, claims.sub, role))
  emit({ type: 'member.added', tenantId: tenant.id, targetSub: claims.sub, role, via })
  return 'created'
}

// Revoke a pending invite. False if there is none.
export async function revokeInvite(db: TenantDb, inviteId: string): Promise<boolean> {
  const rows = await db.sql<{ id: string }[]>`
    UPDATE invites SET status = 'revoked'
     WHERE id = ${inviteId} AND status = 'pending'
    RETURNING id
  `
  return rows.length > 0
}

/**
 * The ways this invite can be accepted right now, for both the issue route and the landing page.
 * - `password`: needs an address and password sign-in on. An operator invite ignores the SSO stance.
 * - `connections`: federated connections. SAML is omitted for emailed invites unless it trusts emails.
 */
export async function resolveInviteDoors(
  db: TenantDb,
  tenant: { plan: string },
  // A workspace link is treated like an invite with an address: the joiner types it and proves it.
  invite: { email: string | null; operatorIssued: boolean; link?: boolean },
): Promise<{ password: boolean; passwordNeedsAddress: boolean; connections: { id: string; kind: 'oidc' | 'platform' | 'saml'; label: string | null; brand: string | null }[] }> {
  const { resolveLoginConnections, localLoginEnabled, loginMethodCeiling } = await import('./login-methods.js')
  const all = await resolveLoginConnections(db, tenant)
  const hasAddress = invite.link === true || !!(invite.email ?? '').trim()
  const passwordOffered = all.some((c) => c.kind === 'local')
  // The operator exemption never passes the deployment ceiling, which also 404s /auth/local/accept.
  const operatorPassword = invite.operatorIssued && loginMethodCeiling().has('local') && (await localLoginEnabled(db))
  const password = hasAddress && (passwordOffered || operatorPassword)
  // Lets the issue route suggest adding an address.
  const passwordNeedsAddress = !hasAddress && (passwordOffered || operatorPassword)
  const connections = all
    .filter((c): c is typeof c & { kind: 'oidc' | 'platform' | 'saml' } => c.kind !== 'local')
    // SAML has no verification attribute, so without trustEmail it would always refuse an emailed
    // invite. OIDC verification is only known at sign-in, so it stays listed.
    .filter((c) => !(hasAddress && c.kind === 'saml' && !c.trustEmail))
    .map((c) => ({ id: c.id, kind: c.kind, label: c.label, brand: c.brand }))
  return { password, passwordNeedsAddress, connections }
}
