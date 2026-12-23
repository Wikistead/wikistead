// Reconciling plan-downgrade commit batch: `pnpm plan:reconcile`.
//
// A downgrade webhook records pending_plan + pending_plan_at instead of switching plans. This batch
// commits downgrades whose grace has elapsed, freezes seat overage, and revokes custom domains the
// new plan lacks. It recomputes from tenant rows on every run, so a missed run catches up and a
// re-run commits nothing twice.
import postgres from 'postgres'
import type { Tenant } from '@wikistead/types'
import { emit } from '@wikistead/events'
import { resolveEntitlements, resolveSeatLimit, isManagedDeployment } from '@wikistead/entitlements'
import { PLAN_DOWNGRADE_GRACE_S, TENANT_PLAN_COLUMNS, resolveTenantPlan, planWithoutGrant, type TenantPlanRow } from '../plan.js'
import { appendOperatorEntry } from '../audit/operator-ledger.js'
import { revokeAllCustomDomains } from '../routes/custom-domains.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import { pool, assertBypassesRls } from '../db/pool.js'
import { requireAdminUrl } from '../db/admin-url.js'
import { exitUnlessPrimary } from '../site-gate.js'
import { bootErrorTracking } from '@wikistead/hooks'

// Deactivate members over the seat cap, newest first, never admins. Reversible via restoreSeatRoom.
// Nothing is deleted. No-op for an unlimited cap. Returns who was frozen so the caller can notify
// them. `sql` must be tenant-scoped: `members` uses FORCE RLS.
export async function freezeSeatOverage(
  sql: postgres.Sql,
  tenantId: string,
  maxSeats: number,
  opts: { dryRun?: boolean } = {},
): Promise<{ frozen: { id: string; sub: string }[] }> {
  if (maxSeats === Infinity) return { frozen: [] }
  const active = await sql<{ id: string; sub: string; role: string }[]>`
    SELECT id, sub, role FROM members WHERE tenant_id = ${tenantId} AND deactivated_at IS NULL
    ORDER BY created_at ASC
  `
  const admins = active.filter((m) => m.role === 'admin')           // always kept
  const nonAdmins = active.filter((m) => m.role !== 'admin')
  const seatsForNonAdmins = Math.max(0, maxSeats - admins.length)   // admins consume seats first
  const toFreeze = nonAdmins.slice(seatsForNonAdmins)               // newest beyond the cap
  if (opts.dryRun) return { frozen: toFreeze.map(({ id, sub }) => ({ id, sub })) }
  for (const m of toFreeze) {
    // Unlike a SCIM deprovision, a 'downgrade_freeze' member still counts as billable. A pending
    // SCIM removal is cleared too: a CHECK constraint rejects rows both pending and deactivated.
    await sql`UPDATE members SET deactivated_at = now(), deactivation_reason = 'downgrade_freeze',
              pending_scim_removal_at = NULL, pending_scim_removal_reason = NULL
              WHERE id = ${m.id} AND deactivated_at IS NULL`
  }
  return { frozen: toFreeze.map(({ id, sub }) => ({ id, sub })) }
}

// Reactivate frozen members, oldest first, as far as free seats allow (everyone for an unlimited
// cap). Idempotent, so the webhook can call it on every subscription event. Grants were kept while
// frozen, so this only updates rows. `sql` must be tenant-scoped.
export async function restoreSeatRoom(
  sql: postgres.Sql,
  tenantId: string,
  maxSeats: number,
): Promise<{ restored: number }> {
  const [{ n }] = await sql<[{ n: string }]>`
    SELECT count(*)::text AS n FROM members WHERE tenant_id = ${tenantId} AND deactivated_at IS NULL`
  const room = maxSeats === Infinity ? Infinity : maxSeats - Number(n)
  if (room <= 0) return { restored: 0 }
  const frozen = await sql<{ id: string }[]>`
    SELECT id FROM members WHERE tenant_id = ${tenantId} AND deactivation_reason = 'downgrade_freeze'
    ORDER BY created_at ASC ${room === Infinity ? sql`` : sql`LIMIT ${room}`}`
  for (const m of frozen) {
    await sql`UPDATE members SET deactivated_at = NULL, deactivation_reason = NULL, updated_at = now()
              WHERE id = ${m.id} AND deactivation_reason = 'downgrade_freeze'`
  }
  return { restored: frozen.length }
}

// Revoke custom domains the committed plan no longer includes, at the same time as the seat freeze.
// Not undone on re-upgrade: DNS may have changed, so the tenant must add and verify the domain again.
// No-op when custom domains are unlimited.
async function revokeCustomDomainsIfLost(
  db: { sql: postgres.Sql; tx: <T>(fn: (tx: postgres.Sql) => Promise<T>) => Promise<T> },
  tenantId: string,
  newPlan: string,
  opts: { dryRun?: boolean } = {},
): Promise<{ revoked: string[]; exempted: number }> {
  if (resolveEntitlements(newPlan).customDomain) return { revoked: [], exempted: 0 }
  return revokeAllCustomDomains(db, tenantId, opts)
}

/** The operator-ledger fact of a settled grant. This is the operator chain, separate from workspace audit actions. */
const PLAN_GRANT_EXPIRED = 'plan_grant.expired'

export interface ReconcilePlansResult {
  /** Downgrades committed. Under dryRun, the number that would be committed, and nothing is written. */
  committed: number
  /** Lapsed plan grants settled (under dryRun, that would be settled). */
  grantsSettled: number
  /** Over-cap seats frozen (under dryRun, that would be frozen). */
  seatsFrozen: number
  domainsRevoked: string[]
  /** Operator-registered (shell) domains skipped. */
  domainsExempted: number
  resolverRegistered: boolean
  dryRun: boolean
}

export async function reconcilePlans(
  sql: postgres.Sql,
  opts: { graceSeconds?: number; dryRun?: boolean } = {},
): Promise<ReconcilePlansResult> {
  // Checked here so every caller gets it: on a non-bypassing role, `tenants` (no RLS) would update
  // while `members` and `custom_domains` (FORCE RLS) return zero rows and every count reads zero.
  await assertBypassesRls(sql)
  const grace = opts.graceSeconds ?? PLAN_DOWNGRADE_GRACE_S
  const dryRun = opts.dryRun ?? false
  // Workspaces pending removal are skipped: revoking custom domains cannot be undone by a restore.
  // The downgrade commits on the first run after a restore. The effective plan is already lower.
  const due = await sql<({ id: string; slug: string; isolation: 'logical' | 'namespace' } & TenantPlanRow)[]>`
    SELECT ${sql(['id', 'slug', 'isolation', ...TENANT_PLAN_COLUMNS])} FROM tenants
    WHERE pending_plan IS NOT NULL
      AND pending_plan_at + make_interval(secs => ${grace}) <= now()
      AND deleted_at IS NULL
  `
  let committed = 0
  let seatsFrozen = 0
  let domainsExempted = 0
  const domainsRevoked: string[] = []
  const enforce = async (t: { id: string; slug: string; isolation: 'logical' | 'namespace'; plan: string }, cap: { plan: string; seatQuantity: number | null }) => {
    // A namespace tenant's live rows are in `ns_<tenant>` and `public` holds only a frozen copy, so use
    // the tenant's own connection for it.
    const tenant = { id: t.id, slug: t.slug, isolation: t.isolation, plan: t.plan } as unknown as Tenant
    const tenantDb = t.isolation === 'namespace' ? await acquireTenantDb(tenant) : null
    // `sql.begin` passes a TransactionSql. The cast matches TenantDb's own `tx`.
    const adminTx = sql.begin.bind(sql) as unknown as <T>(fn: (tx: postgres.Sql) => Promise<T>) => Promise<T>
    const tenantSql = tenantDb ? tenantDb.sql : sql
    const tenantTx = tenantDb ? tenantDb.tx : adminTx
    try {
      // The cap of the newly effective plan, including any seat quantity or plan grant in force.
      seatsFrozen += (await freezeSeatOverage(tenantSql, t.id, resolveSeatLimit(cap), { dryRun })).frozen.length
      // Revoked domains are reported so the operator can delete their certificates.
      const { revoked, exempted } = await revokeCustomDomainsIfLost({ sql: tenantSql, tx: tenantTx }, t.id, cap.plan, { dryRun })
      domainsRevoked.push(...revoked)
      domainsExempted += exempted
    } finally {
      if (tenantDb) await tenantDb.release()
    }
  }
  for (const t of due) {
    // The `pending_plan = ...` guard avoids racing a concurrent upgrade. dryRun writes nothing and
    // previews against the still-pending plan.
    const planCommitted = dryRun
      ? true
      : (await sql`
          UPDATE tenants SET plan = ${t.pending_plan}, pending_plan = NULL, pending_plan_at = NULL
          WHERE id = ${t.id} AND pending_plan = ${t.pending_plan}
        `).count > 0
    if (!planCommitted) continue
    // Effective after the commit: the new plan, raised by any plan grant still in force.
    const after = resolveTenantPlan({ ...t, plan: t.pending_plan!, pending_plan: null, pending_plan_at: null }, { graceSeconds: grace })
    await enforce(t, after)
    if (!dryRun && after.plan !== t.plan) emit({ type: 'tenant.plan_changed', tenantId: t.id, oldPlan: t.plan, newPlan: after.plan })
    committed++
  }

  // Settle lapsed plan grants: apply the lower plan's enforcement once, clear the tenant's grant
  // columns, stamp `settled_at` and record `plan_grant.expired`. Workspaces pending removal wait,
  // as above. A settled grant is never selected again.
  const lapsed = await sql<{ id: string; tenant_id: string }[]>`
    SELECT g.id, g.tenant_id FROM plan_grants g JOIN tenants t ON t.id = g.tenant_id
    WHERE g.settled_at IS NULL AND g.lapses_at IS NOT NULL AND g.lapses_at <= now() AND t.deleted_at IS NULL
    ORDER BY g.lapses_at`
  let grantsSettled = 0
  for (const g of lapsed) {
    type Locked = { id: string; slug: string; isolation: 'logical' | 'namespace' } & TenantPlanRow
    const settled = dryRun
      ? await (async () => {
          const [t] = await sql<Locked[]>`SELECT ${sql(['id', 'slug', 'isolation', ...TENANT_PLAN_COLUMNS])} FROM tenants WHERE id = ${g.tenant_id}`
          return t ? { t, current: t.grant_id === g.id } : null
        })()
      : await sql.begin(async (tx) => {
          const [t] = await tx<Locked[]>`SELECT ${tx(['id', 'slug', 'isolation', ...TENANT_PLAN_COLUMNS])} FROM tenants WHERE id = ${g.tenant_id} FOR UPDATE`
          const stamped = await tx`UPDATE plan_grants SET settled_at = now() WHERE id = ${g.id} AND settled_at IS NULL`
          if (!t || stamped.count === 0) return null
          const current = t.grant_id === g.id
          if (current) {
            await tx`UPDATE tenants SET grant_id = NULL, grant_plan = NULL, grant_seats = NULL, grant_ends_at = NULL, grant_lapses_at = NULL, grant_source = NULL
                     WHERE id = ${t.id} AND grant_id = ${g.id}`
          }
          await appendOperatorEntry(tx as unknown as postgres.TransactionSql, { actor: 'system:plan-reconcile', action: PLAN_GRANT_EXPIRED, target: `workspace:${t.id}`, at: new Date().toISOString() })
          return { t, current }
        })
    if (!settled) continue
    grantsSettled++
    // A superseded grant was never in force, so there is nothing to enforce.
    if (!settled.current) continue
    const before = resolveTenantPlan({ ...settled.t, grant_lapses_at: null }, { graceSeconds: grace })
    const after = planWithoutGrant(settled.t, { graceSeconds: grace })
    await enforce(settled.t, after)
    if (!dryRun && after.plan !== before.plan) emit({ type: 'tenant.plan_changed', tenantId: settled.t.id, oldPlan: before.plan, newPlan: after.plan })
  }
  // Without a registered entitlements resolver every limit is unlimited and nothing is enforced.
  // That is correct for self-host but a misconfiguration for a managed deployment, so it is reported.
  return { committed, grantsSettled, seatsFrozen, domainsRevoked, domainsExempted, resolverRegistered: isManagedDeployment(), dryRun }
}

/** Exported so other callers log the same report as the CLI. */
export function printReconcileReport(r: ReconcilePlansResult, log: (msg: string) => void): void {
  const verb = (done: string, would: string) => (r.dryRun ? would : done)
  if (!r.resolverRegistered) {
    log('plan:reconcile — no entitlements resolver registered: this run enforced nothing (maxSeats/customDomain resolve to unlimited). Expected for self-host; a deployment that enforces plans registers a resolver at boot.')
  }
  // Counts are printed even when zero, so "nothing happened" is distinguishable from "not counted".
  log(`plan:reconcile — ${verb('committed', 'would commit')} ${r.committed} elapsed downgrade(s)`)
  log(`plan:reconcile — ${verb('settled', 'would settle')} ${r.grantsSettled} lapsed plan grant(s)`)
  log(`plan:reconcile — ${verb('froze', 'would freeze')} ${r.seatsFrozen} over-cap seat(s)`)
  log(`plan:reconcile — ${verb('revoked', 'would revoke')} ${r.domainsRevoked.length} custom domain(s)${r.domainsRevoked.length > 0 ? `: ${r.domainsRevoked.join(', ')}` : ''}`)
  log(`plan:reconcile — exempted ${r.domainsExempted} operator-registered (shell) domain(s) from revocation`)
  if (r.domainsRevoked.length > 0 && !r.dryRun) {
    // Certificate cleanup is still manual.
    log('plan:reconcile — delete their cert-manager Certificates by hand')
  }
}

// CLI entry: run only when invoked directly (not when imported by a test).
if (import.meta.url === `file://${process.argv[1]}`) {
  await bootErrorTracking('job:plan-reconcile') // before anything the run can fail on
  await exitUnlessPrimary('plan-reconcile')
  const dryRun = process.argv.includes('--dry-run')
  const adminPool = postgres(requireAdminUrl('plan-reconcile'))
  try {
    printReconcileReport(await reconcilePlans(adminPool, { dryRun }), console.log)
  } finally {
    await adminPool.end()
    // acquireTenantDb uses the app-role pool. End it too or the process waits for idle_timeout.
    await pool.end()
  }
}
