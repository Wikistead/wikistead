import type { FastifyInstance } from 'fastify'
import { requireBillingManager } from '@wikistead/authz'
import { isManagedDeployment, planSellsSeats, requiredPlans, resolveEntitlements, resolveSeatLimit } from '@wikistead/entitlements'
import { tenantCanDeliverMail } from '../email/index.js'
import { currentPeriodStart, getUsage } from '../usage.js'
import { AI_TOKENS } from '../usage-ai.js'
import { billingRegistered, billingCheckoutOptions, billingCustomerExists } from '../billing-sink.js'
import { getStorageUsage } from '../storage-usage.js'
import { isStorageQuotaEnforcing } from '../storage-quota.js'
import { fetchOpenDocumentCount, tenantMaxOpenDocs } from '../collab-doccount.js'
import { billableMemberCount } from '../auth/invites.js'
import { problem } from '../problem.js'

// The routes here are always present: every deployment reads its own entitlements and usage.

// The effective seat cap and where it comes from, so the UI can show "1 of 1 (plan)" or "N of purchased"
// from the raw `seat_quantity` column, which is not exposed for that. `seatLimit: null` means unlimited.
export function seatLimitView(tenant: { plan: string; seatQuantity: number | null; paidSeatQuantity?: number | null; grant?: { active: boolean; seats: number | null } | null }): { seatLimit: number | null; seatLimitSource: 'subscription' | 'grant' | 'plan' | 'unlimited' } {
  const limit = resolveSeatLimit(tenant)
  if (!Number.isFinite(limit)) return { seatLimit: null, seatLimitSource: 'unlimited' }
  if (tenant.grant?.active && tenant.grant.seats != null && limit === tenant.grant.seats && limit !== (tenant.paidSeatQuantity ?? null)) {
    return { seatLimit: limit, seatLimitSource: 'grant' }
  }
  // A plan-table cap is a different number even if a stale quantity sits in the column.
  const fromSubscription = tenant.seatQuantity != null && limit === tenant.seatQuantity
  return { seatLimit: limit, seatLimitSource: fromSubscription ? 'subscription' : 'plan' }
}

/** The plan grant as the billing screen shows it ("Pro until 2027-01-20 (voucher)"), or null. */
export function grantView(tenant: { plan: string; paidPlan?: string; grant?: { plan: string; seats: number | null; endsAt: Date | null; lapsesAt: Date | null; source: string; active: boolean } | null }) {
  const g = tenant.grant
  if (!g?.active) return null
  // `paidPlan` is what the workspace pays for without the grant.
  return { plan: g.plan, seats: g.seats, endsAt: g.endsAt?.toISOString() ?? null, lapsesAt: g.lapsesAt?.toISOString() ?? null, source: g.source, paidPlan: tenant.paidPlan ?? tenant.plan }
}

export async function billingPlugin(app: FastifyInstance) {
  // GET /entitlements: resolved entitlement flags for the tenant's plan, so the client needs no plan logic.
  // `mailDelivery` is not an entitlement either: it tells the UI whether it may say that mail is sent.
  // `selfHosted` is not an entitlement: a self-hosted install and a top-plan hosted tenant have identical
  // limits, and the UI uses the flag to show operator setup help.
  app.get('/entitlements', async (req) => {
    // `requiredPlans` maps each missing feature to the lowest plan that has it (empty on self-host).
    // `seatsPurchasable` lets the invite screen tell "buy more seats" apart from a fixed operator-set plan.
    return { ...resolveEntitlements(req.tenant.plan), maxSeats: resolveSeatLimit(req.tenant), selfHosted: !isManagedDeployment(), requiredPlans: requiredPlans(req.tenant.plan), seatsPurchasable: planSellsSeats(req.tenant.plan), mailDelivery: tenantCanDeliverMail(req.tenant, req.server.email) }
  })

  // GET /billing/usage: read-only view of this period's metered counters next to the plan allowance.
  // Infinite allowances are sent as `null` (unlimited), since JSON has no Infinity.
  app.get('/billing/usage', async (req, reply) => {
    // Usage is billing information. Tenant scoping comes from the RLS-scoped `req.db`.
    try {
      await requireBillingManager(app.fga, req.user.sub, req.tenant.id)
    } catch {
      return problem(reply, 403, 'billing_manager_required', 'forbidden')
    }
    const period = currentPeriodStart()
    const ent = resolveEntitlements(req.tenant.plan)
    const allowance = (v: number) => (Number.isFinite(v) ? v : null) // null = unlimited
    // AI is bring-your-own-key only and BYOK tenants are never capped, so the AI token allowance is
    // always null. `used` still reports the recorded number.
    return {
      periodStart: period,
      plan: req.tenant.plan,
      resources: [
        { resource: AI_TOKENS, used: await getUsage(req.db, AI_TOKENS, period), allowance: null },
      ],
      // Storage is a stock (bytes occupied now) and has no per-period counter, so it is not in `resources`.
      // `allowance` is non-null only while the quota is enforced, and the admin screen's 90% warning keys on it.
      storage: {
        used: await getStorageUsage(req.db, req.tenant.id),
        allowance: isStorageQuotaEnforcing() ? allowance(ent.maxStorageBytes) : null,
        // The plan's figure regardless of enforcement (null = no limit). Display only.
        limit: allowance(ent.maxStorageBytes),
      },
      // Rooms open right now on the collab pods (see collab-doccount.ts). The whole field is null when
      // TENANT_MAX_OPEN_DOCS is unset. `used: null` means the count is unavailable right now.
      openDocuments: await (async () => {
        const allowance = tenantMaxOpenDocs()
        if (allowance == null) return null
        return { used: await fetchOpenDocumentCount(app.valkey, req.tenant.id), allowance }
      })(),
      // `billableMemberCount > seatQuantity` means the workspace is over its cap (suspended members stay
      // billable). Gated on billing being enabled, whatever the plan: self-hosted `pro` tenants have no
      // seat quantity. Each number is nullable and must not be read as 0.
      seats: (billingRegistered() && !!process.env.STRIPE_SECRET_KEY)
        ? {
            billableMemberCount: await billableMemberCount(req.db.sql).catch(() => null),
            // Seats bought. A plan grant's seats are not a purchase.
            seatQuantity: (req.tenant.paidSeatQuantity !== undefined ? req.tenant.paidSeatQuantity : req.tenant.seatQuantity) ?? null,
            ...seatLimitView(req.tenant),
          }
        : null,
    }
  })

  // GET /billing/status: current plan and whether self-serve billing is active.
  // Billing needs both the optional payment routes registered and STRIPE_SECRET_KEY set. Without the routes
  // the controls would hit a 404, and without the key every payment call would fail.
  app.get('/billing/status', async (req) => {
    const billingEnabled = billingRegistered() && !!process.env.STRIPE_SECRET_KEY
    return {
      plan: req.tenant.plan,
      billingEnabled,
      // Checkout options (priced intervals, trial) from the registered billing hook. Null when billing is off
      // or unavailable.
      checkout: billingEnabled ? await billingCheckoutOptions(req.tenant.id) : null,
      // The billing portal needs a customer record (409 without one). Null when billing is off or unavailable.
      billingCustomer: billingEnabled ? await billingCustomerExists(req.tenant.id) : null,
      // A plan granted outside Stripe (voucher or operator grant), already reflected in `plan`.
      grant: grantView(req.tenant),
    }
  })
}
