// A person's account-deletion request: thirty-day grace, guards and cancel. It is stored as
// `deletion_requested_at` / `deletion_due_at` on the member row. The seat is freed only at hard
// delete, so cancel always succeeds. A per-(workspace, person) advisory lock, `erasureLockKey`,
// serializes a cancel against the hard-delete job.
import type { Sql } from 'postgres'
import type { Tenant } from '@wikistead/types'
import type { TenantDb } from '../db/index.js'
import { isLastAdmin } from './last-admin.js'
import { auditIfEntitled } from '../audit/sink.js'
import { revokeRefreshTokensForSub } from './mcp-oauth-refresh.js'
import { enqueueEmailOutbox } from '../email/outbox.js'
import { ACCOUNT_DELETION_SCHEDULED_CLASS } from '../email/account-deletion-classes.js'
import { accountDeletionGuardHook } from './account-deletion-hooks.js'
import { destroyMemberSessions } from './session.js'

/** The same number as a workspace removal and the page trash. */
export const ACCOUNT_DELETION_GRACE_DAYS = 30
/** How long an erased person can still exist inside a backup after the hard delete. */
export const ACCOUNT_DELETION_BACKUP_DAYS = 14

export type DeletionGuardCode = 'sole_admin' | 'sole_member' | 'managed_by_directory'

const GUARD_MESSAGES: Record<DeletionGuardCode, string> = {
  sole_admin: 'you are the last administrator of a workspace that has other members; make someone else an administrator first',
  sole_member: 'you are the only member of this workspace; delete the workspace together with your account',
  managed_by_directory: "your membership is managed by your organisation's directory; ask your administrator to remove you",
}

export class DeletionGuardError extends Error {
  constructor(readonly code: DeletionGuardCode) {
    super(GUARD_MESSAGES[code])
  }
}

export interface DeletionState {
  scheduled: boolean
  requestedAt: string | null
  /** When the hard-delete job may erase the account. */
  purgeAfter: string | null
  graceDays: number
  backupRetentionDays: number
}

export function describeDeletion(row: { deletion_requested_at: Date | null; deletion_due_at: Date | null } | undefined): DeletionState {
  const scheduled = Boolean(row?.deletion_requested_at && row.deletion_due_at)
  return {
    scheduled,
    requestedAt: scheduled ? row!.deletion_requested_at!.toISOString() : null,
    purgeAfter: scheduled ? row!.deletion_due_at!.toISOString() : null,
    graceDays: ACCOUNT_DELETION_GRACE_DAYS,
    backupRetentionDays: ACCOUNT_DELETION_BACKUP_DAYS,
  }
}

export async function readDeletionState(sql: Sql, sub: string): Promise<DeletionState | null> {
  const [row] = await sql<[{ deletion_requested_at: Date | null; deletion_due_at: Date | null }?]>`
    SELECT deletion_requested_at, deletion_due_at FROM members WHERE sub = ${sub}`
  return row ? describeDeletion(row) : null
}

/**
 * Advisory-lock key serializing a hard delete against a cancel. Session-level in the job,
 * transaction-level in a cancel. The two conflict in Postgres.
 */
export function erasureLockKey(sql: Sql, tenantId: string, sub: string) {
  return sql`hashtextextended(${`account-erasure:${tenantId}:${sub}`}, 0)`
}

/**
 * Whether this account can be deleted from this workspace now. Checked at request time and again at
 * hard delete. Returns null when nothing stands in the way. `db` must be tenant-scoped.
 *
 *   sole_admin           last administrator of a workspace with other active members
 *   sole_member          only active member, so the account can go only with the workspace
 *   managed_by_directory (SCIM) the organisation's directory would re-create the member
 */
export async function deletionGuard(sql: Sql, sub: string): Promise<DeletionGuardCode | null> {
  const [me] = await sql<[{ role: string }?]>`SELECT role FROM members WHERE sub = ${sub}`
  if (!me) return null
  // Checked first: if the directory owns the membership, nothing done here would last.
  const hook = accountDeletionGuardHook()
  if (hook && (await hook(sql, sub)) === 'managed_by_directory') return 'managed_by_directory'
  const [others] = await sql<[{ n: number }]>`
    SELECT count(*)::int AS n FROM members WHERE sub <> ${sub} AND deactivated_at IS NULL`
  if ((others?.n ?? 0) === 0) return 'sole_member'
  if (me.role === 'admin' && await isLastAdmin(sql, sub)) return 'sole_admin'
  return null
}

/**
 * Record the request, revoke API keys and MCP tokens (not restored on cancel), queue the mail and
 * audit, in one transaction. The caller destroys sessions. Returns null if already requested.
 */
export async function scheduleAccountDeletion(
  db: TenantDb,
  tenant: Tenant,
  sub: string,
  // Operators honouring an explicit erasure request may use zero days. Users always get the full grace.
  opts: { graceDays?: number } = {},
): Promise<{ state: DeletionState; revokedKeyIds: string[] } | null> {
  const graceDays = opts.graceDays === 0 ? 0 : ACCOUNT_DELETION_GRACE_DAYS
  return db.tx(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${erasureLockKey(tx, tenant.id, sub)})`
    const [row] = await tx<[{ deletion_requested_at: Date; deletion_due_at: Date }?]>`
      UPDATE members
         SET deletion_requested_at = now(),
             deletion_due_at = now() + make_interval(days => ${graceDays}),
             updated_at = now()
       WHERE sub = ${sub} AND deletion_requested_at IS NULL
       RETURNING deletion_requested_at, deletion_due_at`
    if (!row) return null
    const revoked = await tx<{ id: string }[]>`
      UPDATE api_keys SET revoked_at = now() WHERE owner_user_id = ${sub} AND revoked_at IS NULL RETURNING id`
    await revokeRefreshTokensForSub(tx, tenant.id, sub)
    // Every session ends, including the one that asked. The next sign-in shows the "Keep my account" screen.
    await destroyMemberSessions(tenant.id, sub, { within: tx })
    // The mail derives the purge date from this transaction's now(), matching the stored date.
    await enqueueEmailOutbox([{ tenantId: tenant.id, memberSub: sub, class: ACCOUNT_DELETION_SCHEDULED_CLASS }], tx)
    await auditIfEntitled(tx, tenant, { actor: `user:${sub}`, action: 'member.erasure_scheduled', target: `member:${sub}` })
    return { state: describeDeletion(row), revokedKeyIds: revoked.map((k) => k.id) }
  })
}

/**
 * "Keep my account". Waits for a running hard delete (advisory lock). Returns false if there was no
 * pending request.
 */
export async function cancelAccountDeletion(db: TenantDb, tenant: Tenant, sub: string): Promise<boolean> {
  return db.tx(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${erasureLockKey(tx, tenant.id, sub)})`
    const rows = await tx`
      UPDATE members SET deletion_requested_at = NULL, deletion_due_at = NULL, updated_at = now()
       WHERE sub = ${sub} AND deletion_requested_at IS NOT NULL`
    if (rows.count === 0) return false
    await auditIfEntitled(tx, tenant, { actor: `user:${sub}`, action: 'member.erasure_cancelled', target: `member:${sub}` })
    return true
  })
}
