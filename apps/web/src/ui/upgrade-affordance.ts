// Client-side disclosure rule, matching the server's notFound vs entitlementDenied responses
// (entitlement-ux.ts). An authz loss never shows an upgrade hint, because the hint would reveal that
// the resource exists. An entitlement loss shows it only to owner/admin.
export type DisclosureKind = "authz" | "entitlement";
export type ViewerRole = "owner" | "admin" | "member" | "guest";

export function shouldShowUpgradeAffordance(kind: DisclosureKind, role: ViewerRole): boolean {
  if (kind === "authz") return false; // no affordance, not even for admins
  return role === "owner" || role === "admin"; // entitlement loss
}

// Classifies a failed request. Only a positive entitlement signal yields "entitlement":
//   - 404                         → "authz"
//   - 403 with entitlement marker → "entitlement" (upgrade flag, *_not_entitled, upgrade_required)
//   - 403 without a marker        → "authz"
//   - anything else               → null (not a denial)
export function disclosureKindFromError(err: {
  status?: number;
  statusCode?: number;
  code?: string;
  upgrade?: boolean;
}): DisclosureKind | null {
  const status = err.status ?? err.statusCode;
  if (status === 404) return "authz";
  if (status === 403) {
    const marker = err.upgrade === true || (!!err.code && (err.code.endsWith("_not_entitled") || err.code === "upgrade_required"));
    return marker ? "entitlement" : "authz";
  }
  return null;
}

// Cache key for embed/transclude views, scoped to the principal and the plan and policy versions, so
// a revocation or downgrade misses the old entry and principals never share one.
export function versionedCacheKey(
  baseKey: string,
  principal: string,
  planVersion: number,
  policyVersion: number,
): string {
  return `${principal}\x00${planVersion}\x00${policyVersion}\x00${baseKey}`;
}
