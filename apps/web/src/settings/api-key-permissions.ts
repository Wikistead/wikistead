// Resource types on the API key form, in display order. The server validates every cell itself, so a
// stale entry here is just refused.
export type Action = "read" | "write";

export interface ResourceTypeOption {
  /** the wire value, and the i18n key suffix */
  id: string;
  /** false when no route requires `write` on this type. The server refuses such a cell. */
  writable: boolean;
}

export const RESOURCE_TYPE_OPTIONS: readonly ResourceTypeOption[] = [
  { id: "pages", writable: true },
  { id: "page_publishing", writable: true },
  { id: "page_lifecycle", writable: true },
  { id: "page_sharing", writable: true },
  { id: "page_moderation", writable: true },
  { id: "comments", writable: true },
  { id: "attachments", writable: true },
  // No route requires `search: write`, and the server refuses it.
  { id: "search", writable: false },
  { id: "activity", writable: false },
  { id: "spaces", writable: true },
  { id: "space_settings", writable: true },
  { id: "space_publishing", writable: true },
  { id: "space_lifecycle", writable: true },
  { id: "space_sharing", writable: true },
  { id: "space_moderation", writable: true },
  { id: "members", writable: true },
  { id: "roles", writable: true },
  { id: "tenant_settings", writable: true },
  { id: "webhooks", writable: true },
  { id: "analytics", writable: true },
  { id: "audit", writable: false },
];

export type Matrix = Record<string, Action>;

/**
 * A key is `write` if any cell is `write`. This only decides what to request. The server enforces read keys by
 * HTTP method on its own.
 */
export const derivedScope = (matrix: Matrix): Action =>
  Object.values(matrix).some((a) => a === "write") ? "write" : "read";

/**
 * Default lifetime for a new key, so none defaults to never expiring. Not a cap: the tenant's
 * `api_key_max_age_days` is the ceiling and "never" stays selectable.
 */
export const NEW_KEY_DEFAULT_DAYS = 30;

export function newKeyDefaultExpiry(choices: readonly { value: string; days: number | null }[]): string {
  const withDays = choices.filter((c) => c.days !== null);
  if (withDays.length === 0) return choices[0]?.value ?? "";
  const exact = withDays.find((c) => c.days === NEW_KEY_DEFAULT_DAYS);
  if (exact) return exact.value;
  // Else the longest choice under 30 days, or the shortest if all are longer.
  const under = withDays.filter((c) => (c.days as number) < NEW_KEY_DEFAULT_DAYS);
  const pick = under.length > 0
    ? under.reduce((a, b) => ((a.days as number) > (b.days as number) ? a : b))
    : withDays.reduce((a, b) => ((a.days as number) < (b.days as number) ? a : b));
  return pick.value;
}
