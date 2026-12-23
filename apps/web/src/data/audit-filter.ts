/**
 * Audit-log filters for `/audit` and `/audit/export`. Empty fields are omitted from the query.
 */
export interface AuditFilter { actor?: string; category?: string; from?: string; to?: string }

/** `&actor=…&category=…` for the fields that are set; "" for no filter. */
export function auditFilterQuery(f: AuditFilter | undefined): string {
  if (!f) return "";
  return (["actor", "category", "from", "to"] as const)
    .filter((k) => f[k])
    .map((k) => `&${k}=${encodeURIComponent(f[k]!)}`)
    .join("");
}
