// Don't tell a paying workspace hit by a Stripe outage to "upgrade first":
//   409: no billing customer yet (Free, or a plan the operator set by hand)
//   403: this person may not manage billing
//   otherwise: the payment service could not be reached
export function portalFailureKey(err: unknown): string {
  const status = (err as { status?: number } | null)?.status;
  if (status === 409) return "billing.portalNoCustomer";
  if (status === 403) return "billing.portalForbidden";
  return "billing.portalTransient";
}

/**
 * Whether to offer "Manage billing". Only a definite `billingCustomer: false` hides it. When unknown the
 * button stays and portalFailureKey explains a refusal.
 */
export function showManageBilling(billingCustomer: boolean | null | undefined): boolean {
  return billingCustomer !== false;
}
