// An administrator removes their own workspace from its settings screen.
//
// There are three phases. First the request, confirmed by typing the workspace slug and re-authenticating,
// marks `tenants.deleted_at` and destroys nothing. Then comes a thirty-day grace period during which the
// workspace is read-only and can be restored. At expiry the sweep runs (tenant-sweep/removal.ts,
// run by scripts/workspace-removal-sweep.ts). Authorization is `tenant#admin`, and the tenant
// comes from the Host header only, so there is no cross-tenant parameter to tamper with.
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'
import { requireTenantAdmin } from '@wikistead/authz'
import { emit } from '@wikistead/events'
import { captureError } from '@wikistead/hooks'
import { pool } from '../db/pool.js'
import { registry } from '../db/index.js'
import { reauthenticated, locked, countFailure, FACTOR_VERIFY_LOCK_S } from './second-factor.js'
import { notifyAdminsOfRemoval } from '../email/workspace-removal-notices.js'
import { WORKSPACE_REMOVAL_REQUESTED_CLASS, WORKSPACE_REMOVAL_RESTORED_CLASS } from '../email/workspace-removal-classes.js'
import { problem, tooManyRequests } from '../problem.js'

import { WORKSPACE_REMOVAL_GRACE_DAYS, BACKUP_RETENTION_DAYS } from '../workspace-removal-window.js'
export { WORKSPACE_REMOVAL_GRACE_DAYS, BACKUP_RETENTION_DAYS }

const REMOVAL_PATH = '/tenant/removal'
// What every member may know: that the workspace is going away, and when. Read by the banner.
const NOTICE_PATH = '/tenant/removal-notice'
// The administrators' "paid plan ended with the removal" notice, dismissed here.
const PLAN_NOTICE_PATH = '/tenant/removal/plan-notice'

/**
 * Predicate for the write freeze. Any non-read method is a write, except sign-in routes (members
 * must still reach a read-only workspace) and the removal routes (restore is a DELETE).
 */
export function isFrozenWrite(method: string, url: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false
  const path = url.split('?', 1)[0]!
  if (path === REMOVAL_PATH) return false
  // A person's own account-deletion request: cancelling must always work, and a member of a
  // workspace being removed may still delete their account.
  if (path === '/me/deletion') return false
  if (path.startsWith('/auth/')) return false
  return true
}

/**
 * Billing hooks, empty by default. A hook runs on request and again on restore. Neither hook can
 * refuse: the request is already recorded and the restore has already reopened the workspace when
 * they run. `requestedAt` identifies the removal so calls can be keyed per removal.
 */
export interface WorkspaceRemovalHooks {
  onRequested?: (tenantId: string, removal: { requestedAt: Date }) => Promise<void>
  onRestored?: (tenantId: string, removal: { requestedAt: Date }) => Promise<void>
}
let hooks: WorkspaceRemovalHooks = {}
export function registerWorkspaceRemovalHooks(h: WorkspaceRemovalHooks): void { hooks = h }
export function resetWorkspaceRemovalHooks(): void { hooks = {} }

interface RemovalRow { deleted_at: Date | null; deletion_requested_by: string | null; isolation: string; removal_plan_ended_at?: Date | null }

function describe(row: RemovalRow | undefined) {
  if (!row?.deleted_at) {
    return {
      scheduled: false as const, graceDays: WORKSPACE_REMOVAL_GRACE_DAYS, backupRetentionDays: BACKUP_RETENTION_DAYS,
      // Set when a restore could not keep the paid plan (the period ended during the grace, or
      // Stripe refused the undo). The workspace is on, or moving to, the Free plan.
      paidPlanEnded: row?.removal_plan_ended_at ? { at: row.removal_plan_ended_at.toISOString() } : null,
    }
  }
  const purgeAfter = new Date(row.deleted_at.getTime() + WORKSPACE_REMOVAL_GRACE_DAYS * 86_400_000)
  return {
    scheduled: true as const,
    requestedAt: row.deleted_at.toISOString(),
    requestedBy: row.deletion_requested_by,
    purgeAfter: purgeAfter.toISOString(),
    graceDays: WORKSPACE_REMOVAL_GRACE_DAYS,
    backupRetentionDays: BACKUP_RETENTION_DAYS,
  }
}

/**
 * Start the removal grace period of `tenant`, requested by `sub`. The caller has already
 * authorized: this route, or a sole member deleting their account with the workspace
 * (routes/account-deletion.ts).
 */
export async function requestWorkspaceRemoval(
  tenant: Pick<Tenant, 'id' | 'slug' | 'customDomain'>,
  sub: string,
  log: { error: (obj: unknown, msg: string) => void },
): Promise<{ ok: true; row: RemovalRow } | { ok: false; code: 'removal_needs_operator' | 'removal_already_scheduled' }> {
  const [row] = await pool<RemovalRow[]>`SELECT deleted_at, deletion_requested_by, isolation FROM tenants WHERE id = ${tenant.id}`
  // A namespace-promoted workspace has its own physical store that the sweep cannot reach, so
  // its removal could never complete.
  if (row?.isolation === 'namespace') return { ok: false, code: 'removal_needs_operator' }
  const [updated] = await pool<RemovalRow[]>`
    UPDATE tenants SET deleted_at = now(), deletion_requested_by = ${sub}
    WHERE id = ${tenant.id} AND deleted_at IS NULL
    RETURNING deleted_at, deletion_requested_by, isolation`
  if (!updated) return { ok: false, code: 'removal_already_scheduled' }
  registry.forget(tenant)
  emit({ type: 'tenant.removal_requested', tenantId: tenant.id, actorId: sub })
  // Billing runs after the column is set, so a cancellation failure still leaves the workspace
  // frozen. The failure is recorded on the row. The next sweep pass writes it to the operator
  // ledger and reports the workspace until someone reconciles it.
  try { await hooks.onRequested?.(tenant.id, { requestedAt: updated.deleted_at! }) } catch (err) {
    log.error({ err }, 'workspace removal: billing hook failed')
    captureError(err, { worker: 'workspace-removal-billing' })
    await pool`UPDATE tenants SET removal_billing_failed_at = now(), removal_billing_failure_recorded_at = NULL WHERE id = ${tenant.id}`
  }
  // Notify every administrator. This notification class is allowed through the freeze.
  await notifyAdminsOfRemoval(tenant.id, WORKSPACE_REMOVAL_REQUESTED_CLASS)
  return { ok: true, row: updated }
}

/**
 * Restore `tenant` from its removal grace period. The caller is an administrator.
 *
 * The workspace reopens first and billing is settled afterwards, because billing cannot block a restore.
 * The billing hook undoes the scheduled cancellation if the subscription is still running.
 * Otherwise the workspace drops to Free and administrators are pointed to the normal upgrade
 * Checkout. A restore never creates a subscription itself: a server-created one could not
 * change its card or pass 3-D Secure, and a refused payment would leave the workspace frozen.
 */
export async function restoreWorkspaceRemoval(
  tenant: Pick<Tenant, 'id' | 'slug' | 'customDomain'>,
  sub: string,
  log: { error: (obj: unknown, msg: string) => void },
): Promise<{ ok: true; paidPlanEnded: Date | null } | { ok: false; code: 'removal_not_scheduled' | 'removal_grace_expired' }> {
  const [row] = await pool<{ deleted_at: Date | null }[]>`SELECT deleted_at FROM tenants WHERE id = ${tenant.id}`
  if (!row?.deleted_at) return { ok: false, code: 'removal_not_scheduled' }
  if (Date.now() > row.deleted_at.getTime() + WORKSPACE_REMOVAL_GRACE_DAYS * 86_400_000) return { ok: false, code: 'removal_grace_expired' }
  // Conditional clear. The sweep claims a workspace by setting `removal_sweep_started_at` under
  // the same row lock, so exactly one of restore and sweep wins. The database decides it, whatever the
  // window check above saw.
  const cleared = await pool`
    UPDATE tenants SET deleted_at = NULL, deletion_requested_by = NULL,
                       removal_billing_failed_at = NULL, removal_billing_failure_recorded_at = NULL,
                       removal_reminder_enqueued_at = NULL
    WHERE id = ${tenant.id} AND deleted_at IS NOT NULL AND removal_sweep_started_at IS NULL
      AND deleted_at > now() - make_interval(days => ${WORKSPACE_REMOVAL_GRACE_DAYS})`
  registry.forget(tenant)
  // A restore that lost to the sweep skips billing.
  if (cleared.count === 0) return { ok: false, code: 'removal_grace_expired' }
  // Billing after the reopen. A failure is logged and captured without being returned: the hook has
  // already set the "paid plan ended" notice and the administrator can re-subscribe via Checkout.
  try { await hooks.onRestored?.(tenant.id, { requestedAt: row.deleted_at }) } catch (err) {
    log.error({ err }, 'workspace removal: billing restore hook failed; the paid plan ends with its period')
    captureError(err, { worker: 'workspace-removal-billing' })
  }
  const [after] = await pool<{ removal_plan_ended_at: Date | null }[]>`SELECT removal_plan_ended_at FROM tenants WHERE id = ${tenant.id}`
  emit({ type: 'tenant.removal_cancelled', tenantId: tenant.id, actorId: sub })
  await notifyAdminsOfRemoval(tenant.id, WORKSPACE_REMOVAL_RESTORED_CLASS) // and every administrator hears it was taken back
  return { ok: true, paidPlanEnded: after?.removal_plan_ended_at ?? null }
}

export async function workspaceRemovalPlugin(app: FastifyInstance) {
  // `tenants` is a global table without RLS, so these queries use the bare pool, scoped by the
  // Host-resolved tenant id.
  const load = async (tenantId: string) => {
    const [row] = await pool<RemovalRow[]>`
      SELECT deleted_at, deletion_requested_by, isolation, removal_plan_ended_at FROM tenants WHERE id = ${tenantId}`
    return row
  }

  // Any signed-in member of this workspace: only the state and purge date, never who asked. Not
  // admin-only, since everyone needs to know why their writes are refused.
  app.get(NOTICE_PATH, async (req) => {
    const row = await load(req.tenant.id)
    if (!row?.deleted_at) return { scheduled: false as const }
    return { scheduled: true as const, purgeAfter: new Date(row.deleted_at.getTime() + WORKSPACE_REMOVAL_GRACE_DAYS * 86_400_000).toISOString() }
  })

  app.get(REMOVAL_PATH, async (req) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    // `slug`: what the administrator types to confirm. It is already in their URL.
    return { ...describe(await load(req.tenant.id)), slug: req.tenant.slug }
  })

  app.post<{ Body: { confirmSlug?: unknown; password?: unknown; code?: unknown; passkey?: unknown } }>(REMOVAL_PATH, async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const body = req.body ?? {}
    // Compared exactly, so a near miss never schedules anything.
    if (typeof body.confirmSlug !== 'string' || body.confirmSlug.trim() !== req.tenant.slug) {
      return problem(reply, 400, 'confirm_mismatch', 'type the workspace name to confirm')
    }
    // A stolen session alone must not be able to schedule removal. Same re-authentication and
    // lockout counter as minting recovery codes.
    if (await locked(app.valkey, req.tenant.id, req.user.sub)) {
      return tooManyRequests(reply, { code: 'factor_locked', retryAfterS: FACTOR_VERIFY_LOCK_S, detail: 'too many attempts — try again later' })
    }
    if (!(await reauthenticated(app, req as never, body))) {
      await countFailure(app.valkey, req.tenant.id, req.user.sub)
      return problem(reply, 401, 'reauth_required', 're-authenticate to remove this workspace')
    }
    const r = await requestWorkspaceRemoval(req.tenant, req.user.sub, req.log)
    if (!r.ok) {
      return r.code === 'removal_needs_operator'
        ? problem(reply, 409, 'removal_needs_operator', 'this workspace must be removed by the operator')
        : problem(reply, 409, 'removal_already_scheduled', 'removal is already scheduled')
    }
    return reply.code(202).send(describe(r.row))
  })

  // Restore: one action, while nothing has been destroyed yet.
  app.delete(REMOVAL_PATH, async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const r = await restoreWorkspaceRemoval(req.tenant, req.user.sub, req.log)
    if (r.ok) {
      return reply.code(200).send({ ...describe(await load(req.tenant.id)), slug: req.tenant.slug })
    }
    if (r.code === 'removal_not_scheduled') return problem(reply, 409, 'removal_not_scheduled', 'no removal is scheduled')
    return problem(reply, 410, 'removal_grace_expired', 'the grace period has ended')
  })

  // Dismisses the "paid plan ended" notice.
  app.delete(PLAN_NOTICE_PATH, async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    await pool`UPDATE tenants SET removal_plan_ended_at = NULL WHERE id = ${req.tenant.id}`
    return reply.code(204).send()
  })
}
