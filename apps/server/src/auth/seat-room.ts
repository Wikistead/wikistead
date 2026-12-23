import type { Sql } from 'postgres'
import { resolveSeatLimit } from '@wikistead/entitlements'
import { resolveTenantPlan, TENANT_PLAN_COLUMNS, type TenantPlanRow } from '../plan.js'
import { restoreSeatRoom } from '../scripts/plan-reconcile.js'

// When a seat frees up (member deleted or deprovisioned), restore members frozen by an earlier seat
// reduction instead of waiting for the next billing event, since admins cannot unfreeze them by hand.
// Call inside the transaction that freed the seat, with the seat lock held. Reads plan and quantity fresh
// and restores oldest first, as many as fit. With an unlimited cap it does nothing.
export async function restoreSeatRoomAfterFree(tx: Sql, tenantId: string): Promise<number> {
  const [t] = await tx<TenantPlanRow[]>`SELECT ${tx([...TENANT_PLAN_COLUMNS])} FROM tenants WHERE id = ${tenantId}`
  if (!t) return 0
  // The same rule the registry applies, plan grant included.
  const cap = resolveSeatLimit(resolveTenantPlan(t))
  if (!Number.isFinite(cap)) return 0
  return (await restoreSeatRoom(tx, tenantId, cap)).restored
}
