// Plan resolution: downgrade grace and plan grants. Pure helpers with no I/O.
import { readIntEnv } from './env-number.js'

// Grace window before a downgrade's reduced entitlements take effect.
export const PLAN_DOWNGRADE_GRACE_S = readIntEnv('PLAN_DOWNGRADE_GRACE_S', process.env.PLAN_DOWNGRADE_GRACE_S, 7 * 24 * 60 * 60, { min: 0 })

// Unknown plans rank lowest, so an unrecognized target is treated as a downgrade, which is deferred and never cuts access at once.
const RANK: Record<string, number> = { free: 0, pro: 1, team: 2 }
export function planRank(plan: string): number {
  return RANK[plan] ?? 0
}
export function isDowngrade(from: string, to: string): boolean {
  return planRank(to) < planRank(from)
}

// With a pending downgrade, keep the old plan until the grace elapses, then the new one, even if the
// reconcile batch has not committed it yet.
export function effectivePlan(args: {
  plan: string
  pendingPlan: string | null
  pendingPlanAt: Date | null
  graceSeconds?: number
  now?: number
}): string {
  if (!args.pendingPlan || !args.pendingPlanAt) return args.plan
  const grace = args.graceSeconds ?? PLAN_DOWNGRADE_GRACE_S
  const now = args.now ?? Date.now()
  return args.pendingPlanAt.getTime() + grace * 1000 <= now ? args.pendingPlan : args.plan
}


// A plan grant (operator grant or redeemed voucher) gives a workspace a plan, with seats for Pro, outside
// Stripe. `tenants.plan` stays Stripe's, and the grant lives in its own columns.

/** The tenant columns needed to resolve the effective plan, including the grant. */
export const TENANT_PLAN_COLUMNS = [
  'plan', 'pending_plan', 'pending_plan_at', 'seat_quantity',
  'grant_id', 'grant_plan', 'grant_seats', 'grant_ends_at', 'grant_lapses_at', 'grant_source',
] as const

export interface TenantPlanRow {
  plan: string
  pending_plan: string | null
  pending_plan_at: Date | null
  seat_quantity: number | null
  grant_id?: string | null
  grant_plan?: string | null
  grant_seats?: number | null
  grant_ends_at?: Date | null
  grant_lapses_at?: Date | null
  grant_source?: string | null
}

export interface TenantGrantView {
  id: string
  plan: string
  seats: number | null
  /** The grant's own end (what the workspace was told), or null for a grant with no end. */
  endsAt: Date | null
  /** The instant it stops counting: `endsAt` plus the downgrade grace, or the revocation instant. Null = no end. */
  lapsesAt: Date | null
  source: 'voucher' | 'operator'
  /** Whether the grant counts right now (before `lapsesAt`). */
  active: boolean
}

export interface ResolvedTenantPlan {
  /** The plan every entitlement resolves from: the higher of Stripe's effective plan and an active grant. */
  plan: string
  /** The seat quantity the seat cap reads: for Pro, the higher of the paid quantity and an active Pro grant's seats. */
  seatQuantity: number | null
  /** The quantity Stripe recorded (what was bought), unchanged by any grant. */
  paidSeatQuantity: number | null
  /** The plan Stripe gives (with the downgrade grace), without any grant: what the workspace pays for. */
  paidPlan: string
  grant: TenantGrantView | null
}

/**
 * The effective plan of a workspace: Stripe's plan with its downgrade grace, raised by an active grant.
 * A grant only raises: it never lowers a paid plan or a paid seat quantity.
 */
export function resolveTenantPlan(row: TenantPlanRow, opts: { graceSeconds?: number; now?: number } = {}): ResolvedTenantPlan {
  const now = opts.now ?? Date.now()
  const stripePlan = effectivePlan({ plan: row.plan, pendingPlan: row.pending_plan, pendingPlanAt: row.pending_plan_at, graceSeconds: opts.graceSeconds, now })
  const grant: TenantGrantView | null = row.grant_id && row.grant_plan
    ? {
        id: row.grant_id,
        plan: row.grant_plan,
        seats: row.grant_seats ?? null,
        endsAt: row.grant_ends_at ?? null,
        lapsesAt: row.grant_lapses_at ?? null,
        source: row.grant_source === 'voucher' ? 'voucher' : 'operator',
        active: row.grant_lapses_at == null || row.grant_lapses_at.getTime() > now,
      }
    : null
  const paid = row.seat_quantity
  if (!grant?.active) return { plan: stripePlan, seatQuantity: paid, paidSeatQuantity: paid, paidPlan: stripePlan, grant }
  const plan = planRank(grant.plan) > planRank(stripePlan) ? grant.plan : stripePlan
  // Only Pro is billed per seat.
  const grantSeats = grant.plan === 'pro' && plan === 'pro' ? grant.seats : null
  const seatQuantity = grantSeats == null ? paid : paid == null ? grantSeats : Math.max(paid, grantSeats)
  return { plan, seatQuantity, paidSeatQuantity: paid, paidPlan: stripePlan, grant }
}

/** The plan a workspace has once its grant no longer counts (what the reconcile batch enforces at the grant's lapse). */
export function planWithoutGrant(row: TenantPlanRow, opts: { graceSeconds?: number; now?: number } = {}): { plan: string; seatQuantity: number | null } {
  const r = resolveTenantPlan({ ...row, grant_id: null, grant_plan: null }, opts)
  return { plan: r.plan, seatQuantity: r.seatQuantity }
}
