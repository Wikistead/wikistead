// Whether a tenant is entitled to SAML SSO: the registered predicate's answer, or false when none
// is registered. Not read from resolveEntitlements(), which is unlimited by default and would count
// an imported SAML row as a working sign-in method.

export type SamlEntitlementPredicate = (tenant: { plan: string }) => boolean

let predicate: SamlEntitlementPredicate | null = null

// Called at startup and by tests. Last registration wins.
export function registerSamlEntitlement(p: SamlEntitlementPredicate): void {
  predicate = p
}

/** For tests: remove the predicate so the answer is false again. */
export function resetSamlEntitlement(): void {
  predicate = null
}

/** Whether this tenant is entitled to SAML SSO. */
export function samlEntitled(tenant: { plan: string }): boolean {
  return predicate ? predicate(tenant) : false
}
