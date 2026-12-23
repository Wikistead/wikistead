// A change to a tenant's admins may let a pending SCIM removal complete early. Until a handler is
// registered here, the call is a no-op.
import type { OpenFgaClient } from '@openfga/sdk'
import type IORedis from 'ioredis'
import type { TenantDb } from '../db/index.js'
import { captureError } from '@wikistead/hooks'

export type ScimReconcileHook = (
  deps: { db: TenantDb; fga: OpenFgaClient; valkey?: IORedis },
  tenant: { id: string; plan: string },
) => Promise<void>

let hook: ScimReconcileHook | null = null

/** Called once at startup. Last registration wins. */
export function registerScimReconcileHook(h: ScimReconcileHook): void {
  hook = h
}

/**
 * Re-evaluate this tenant's pending SCIM removals now, using the caller's `db`, `fga` and `valkey`.
 * `valkey` is required because the removal goes through `suspendMember`, which must also end the
 * member's sessions.
 *
 * Best-effort: errors are logged and swallowed so they never fail the caller's request. The hourly
 * sweep retries.
 */
export async function reconcilePendingScimRemovalsIfRegistered(
  deps: { db: TenantDb; fga: OpenFgaClient; valkey?: IORedis },
  tenant: { id: string; plan: string },
): Promise<void> {
  if (!hook) return
  try {
    await hook(deps, tenant)
  } catch (e) {
    captureError(e, { worker: 'scim-reconcile', tenantId: tenant.id })
    console.error(JSON.stringify({
      msg: 'scim reconcile: fast-path hook failed (best-effort — the hourly sweep is the correctness backstop)',
      tenantId: tenant.id, error: e instanceof Error ? e.message : String(e),
    }))
  }
}
