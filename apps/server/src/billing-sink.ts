// Registration marker for billing, same shape as scim-sink.ts. `/billing/status` reports billing
// as enabled only when this marker is set and a real STRIPE_SECRET_KEY is configured. The admin
// nav uses it to show `billing` instead of `usage`.

/** What checkout offers a workspace: the intervals that have a price, and the trial length if any. */
export interface BillingCheckoutOptions { intervals: Array<'month' | 'year'>; trialDays: number | null }

let registered = false
let checkoutOptionsProvider: ((tenantId: string) => Promise<BillingCheckoutOptions>) | null = null
let customerExistsProvider: ((tenantId: string) => Promise<boolean>) | null = null

/**
 * Called once at startup. `checkoutOptions` lets `/billing/status` report what checkout offers
 * without knowing about prices or trials.
 */
export function registerBilling(opts: {
  checkoutOptions?: (tenantId: string) => Promise<BillingCheckoutOptions>
  /** Does this workspace have a billing customer (the thing the billing portal opens)? */
  customerExists?: (tenantId: string) => Promise<boolean>
} = {}): void {
  registered = true
  checkoutOptionsProvider = opts.checkoutOptions ?? null
  customerExistsProvider = opts.customerExists ?? null
}

/** Test-only: reset to the default. */
export function resetBillingRegistration(): void {
  registered = false
  checkoutOptionsProvider = null
  customerExistsProvider = null
}

/** What checkout offers this workspace, or null when unavailable. Never throws. */
export async function billingCheckoutOptions(tenantId: string): Promise<BillingCheckoutOptions | null> {
  if (!registered || !checkoutOptionsProvider) return null
  try { return await checkoutOptionsProvider(tenantId) } catch { return null }
}

/** Whether this workspace has a billing customer, or null when unknown. Never throws. */
export async function billingCustomerExists(tenantId: string): Promise<boolean | null> {
  if (!registered || !customerExistsProvider) return null
  try { return await customerExistsProvider(tenantId) } catch { return null }
}

/** Is billing registered at all? */
export function billingRegistered(): boolean {
  return registered
}
