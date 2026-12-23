import type { OpenFgaClient } from '@openfga/sdk'
import { writeTuples, deleteTuples } from '@wikistead/authz'
import { resolveSeatLimit } from '@wikistead/entitlements'
import { emit } from '@wikistead/events'
import type IORedis from 'ioredis'
import type { TenantDb } from '../db/index.js'
import { billableMemberCount, lockSeats, type SeatTenant } from './invites.js'
import { restoreSeatRoomAfterFree } from './seat-room.js'
import { syncMemberGroups } from './group-sync.js'
import { isLastAdmin } from './last-admin.js'
import { assertClosingIsSafe, assertNotLastExemptAdmin } from './login-methods.js'
import { destroyMemberSessions } from './session.js'
import { auditIfEntitled } from '../audit/sink.js'
import { reconcilePendingScimRemovalsIfRegistered } from './scim-reconcile-seam.js'
import { revokeRefreshTokensForSub } from './mcp-oauth-refresh.js'

// Member suspension, used by admins and SCIM alike. It blocks sign-in, strips tenant and group tuples,
// revokes API keys and sessions, and refuses the last admin, while keeping the row so the person can return.
export type SuspensionReason = 'scim' | 'admin'

/**
 * Two predicates on purpose, since they need opposite defaults for an unknown reason:
 * `fga:resync` rebuilds grants from an allowlist (unknown stays stripped), while SCIM may treat only
 * its own reason as already done (unknown must not count as suspended).
 */
// Plan downgrade freezes keep their tuples, so a resync must restore them.
const REASONS_THAT_KEEP_GRANTS = new Set(['downgrade_freeze'])
export const grantsShouldBeRebuilt = (deactivatedAt: unknown, reason: string | null): boolean =>
  !deactivatedAt || REASONS_THAT_KEEP_GRANTS.has(reason ?? '')

/** Only a SCIM suspension counts as already done for SCIM. */
export const isScimSuspension = (reason: string | null): boolean => reason === 'scim'

interface MemberState {
  role: string
  groups: string[] | null
  deactivated_at: Date | null
  deactivation_reason: string | null
}

/** Idempotency rule shared by the pre-check and the transaction. */
const isIdempotentNoop = (m: MemberState, reason: SuspensionReason): boolean =>
  (!!m.deactivated_at && m.deactivation_reason === reason) ||
  (reason === 'scim' && !!m.deactivated_at && !isScimSuspension(m.deactivation_reason))

export class LastAdminSuspensionError extends Error {
  statusCode = 409
  code = 'last_admin'
  constructor() { super('the last admin cannot be suspended — promote somebody else first') }
}

export type SuspendOutcome = 'changed' | 'already' | 'notMember'

/**
 * Suspend a member. An admin may suspend a downgrade-frozen member, which rewrites the reason to
 * `'admin'`. The seat stays billable (only `'scim'` releases it).
 */
export async function suspendMember(
  deps: { db: TenantDb; fga: OpenFgaClient; valkey?: IORedis },
  tenant: { id: string; plan: string },
  sub: string,
  opts: { reason: SuspensionReason; actor: string; confirm?: boolean },
): Promise<SuspendOutcome> {
  // Floor checks, before the transaction, skipped for no-ops so a repeat does not ask to confirm.
  // `isLastAdmin` goes first: SCIM translates its error but passes the floor guards' plain 409 through.
  // SCIM cannot confirm, so it auto-confirms, and any floor it crosses is audited.
  const isScim = opts.reason === 'scim'
  const crossed: Array<'sso_exempt' | 'last_signin_admin'> = []
  const [pre] = await deps.db.sql<MemberState[]>`
    SELECT role, groups, deactivated_at, deactivation_reason FROM members WHERE sub = ${sub}`
  if (pre && pre.role === 'admin' && !isIdempotentNoop(pre, opts.reason) && !(await isLastAdmin(deps.db.sql, sub))) {
    const confirm = isScim ? true : !!opts.confirm
    if (await assertNotLastExemptAdmin(deps.db, tenant, sub, confirm)) crossed.push('sso_exempt')
    if (await assertClosingIsSafe(deps.db, tenant, { deactivating: sub }, { confirm })) crossed.push('last_signin_admin')
  }

  let revoked: string[] = []
  const outcome = await deps.db.tx(async (tx): Promise<SuspendOutcome> => {
    // Reading in a transaction does not serialize. The lock stops two admins suspending each other.
    await lockSeats(tx, tenant.id)
    const [m] = await tx<MemberState[]>`
      SELECT role, groups, deactivated_at, deactivation_reason FROM members WHERE sub = ${sub}`
    if (!m) return 'notMember'
    // A frozen member is not "already suspended" to an admin.
    if (isIdempotentNoop(m, opts.reason)) return 'already'
    if (m.role === 'admin' && (await isLastAdmin(tx, sub))) throw new LastAdminSuspensionError()

    const prevGroups = m.groups ?? []
    // Every `deactivated_at = now()` writer must also clear the pending SCIM removal (CHECK constraint,
    // migration 134). A test enforces this.
    await tx`UPDATE members SET deactivated_at = now(), deactivation_reason = ${opts.reason},
             pending_scim_removal_at = NULL, pending_scim_removal_reason = NULL,
             groups = ${deps.db.sql.array([])}, updated_at = now() WHERE sub = ${sub}`
    // SCIM deprovisioning releases the seat, while admin suspension keeps it.
    if (opts.reason === 'scim') await restoreSeatRoomAfterFree(tx, tenant.id)
    // `verifyApiKey` checks only `revoked_at`, so keys must be revoked. They are not restored.
    const revokedKeys = await tx<{ id: string }[]>`
      UPDATE api_keys SET revoked_at = now() WHERE owner_user_id = ${sub} AND revoked_at IS NULL RETURNING id`
    // MCP refresh tokens too, also not restored.
    await revokeRefreshTokensForSub(tx, tenant.id, sub)
    // FGA last, so a failure rolls back.
    await syncMemberGroups(deps.fga, tenant.id, sub, prevGroups, [])
    const tuples = [{ user: `user:${sub}`, relation: 'member', object: `tenant:${tenant.id}` }]
    if (m.role === 'admin') tuples.push({ user: `user:${sub}`, relation: 'admin', object: `tenant:${tenant.id}` })
    await deleteTuples(deps.fga, tuples)
    await auditIfEntitled(tx, tenant, {
      actor: opts.actor,
      action: opts.reason === 'scim' ? 'member.removed' : 'member.suspended',
      target: `user:${sub}`,
    })
    // A crossed floor gets its own ledger row, the only signal that it happened.
    for (const floor of crossed) {
      await auditIfEntitled(tx, tenant, {
        actor: opts.actor,
        action: floor === 'sso_exempt' ? 'tenant.sso_exempt_floor_emptied' : 'admin.last_signin_administrator_closed',
        target: `user:${sub}`,
      })
    }
    for (const k of revokedKeys) {
      await auditIfEntitled(tx, tenant, { actor: opts.actor, action: 'api_key.revoked', target: `api_key:${k.id}` })
    }
    revoked = revokedKeys.map((k) => k.id)
    return 'changed'
  })
  // Emit after commit, so subscribers never hear of a rolled-back revocation.
  if (outcome === 'changed') {
    emit(opts.reason === 'scim'
      ? { type: 'member.removed', tenantId: tenant.id, actorId: opts.actor, targetSub: sub }
      : { type: 'member.suspended', tenantId: tenant.id, actorId: opts.actor, targetSub: sub })
    for (const id of revoked) emit({ type: 'api_key.revoked', tenantId: tenant.id, keyId: id, actorId: opts.actor })
    if (deps.valkey) await destroyMemberSessions(deps.valkey, tenant.id, sub)
  }
  return outcome
}

export type ReactivateOutcome = 'ok' | 'notMember' | 'notYours' | 'seatLimit'

/**
 * Bring back a suspended member. `allow` lists the reasons this caller may undo, so an admin cannot
 * restore someone the IdP removed. Groups stay cleared until the next IdP sign-in.
 */
export async function reactivateMember(
  // `valkey` is only forwarded to the SCIM reconcile hook.
  deps: { db: TenantDb; fga: OpenFgaClient; valkey?: IORedis },
  tenant: SeatTenant,
  sub: string,
  opts: { allow: readonly SuspensionReason[]; actor: string },
): Promise<ReactivateOutcome> {
  let restoredRole: string | null = null
  const result = await deps.db.tx(async (tx): Promise<ReactivateOutcome> => {
    await lockSeats(tx, tenant.id)
    const [m] = await tx<MemberState[]>`
      SELECT role, groups, deactivated_at, deactivation_reason FROM members WHERE sub = ${sub}`
    if (!m) return 'notMember'
    if (!m.deactivated_at) return 'ok' // already active (idempotent)
    if (!opts.allow.includes((m.deactivation_reason ?? '') as SuspensionReason)) return 'notYours'
    // Returning takes a seat again, so re-check the cap.
    const maxSeats = resolveSeatLimit(tenant)
    if (isFinite(maxSeats) && (await billableMemberCount(tx)) >= maxSeats) return 'seatLimit'
    await tx`UPDATE members SET deactivated_at = NULL, deactivation_reason = NULL, updated_at = now() WHERE sub = ${sub}`
    const tuples = [{ user: `user:${sub}`, relation: 'member', object: `tenant:${tenant.id}` }]
    if (m.role === 'admin') tuples.push({ user: `user:${sub}`, relation: 'admin', object: `tenant:${tenant.id}` })
    await writeTuples(deps.fga, tuples)
    restoredRole = m.role
    await auditIfEntitled(tx, tenant, {
      actor: opts.actor,
      action: opts.actor === 'scim' ? 'member.added' : 'member.reactivated',
      target: `user:${sub}`,
    })
    return 'ok'
  })
  if (result === 'ok' && restoredRole) {
    emit(opts.actor === 'scim'
      ? { type: 'member.added', tenantId: tenant.id, targetSub: sub, role: restoredRole, via: 'provision' }
      : { type: 'member.reactivated', tenantId: tenant.id, actorId: opts.actor, targetSub: sub })
    // Restoring an admin can unblock a pending SCIM removal.
    if (restoredRole === 'admin') await reconcilePendingScimRemovalsIfRegistered(deps, tenant)
  }
  return result
}
