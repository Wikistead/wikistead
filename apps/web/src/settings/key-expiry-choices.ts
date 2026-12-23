// API key lifetimes offered under the tenant's ceiling. The ceiling itself is always offered, so a
// ceiling below every preset (e.g. 3 days) still leaves a choice.
const LADDER = [7, 30, 90, 365] as const;

export interface ExpiryChoice {
  /** Days, or "" for never (`null` on the wire). */
  value: string;
  days: number | null;
}

/**
 * @param maxAgeDays the tenant's ceiling, or null for none.
 */
export function expiryChoices(maxAgeDays: number | null | undefined): ExpiryChoice[] {
  if (maxAgeDays == null) {
    return [{ value: "", days: null }, ...LADDER.map((d) => ({ value: String(d), days: d }))];
  }
  // The server rejects ceilings below 1. Clamp so the control is never empty.
  const cap = Math.max(1, Math.floor(maxAgeDays));
  const rungs = LADDER.filter((d) => d < cap);
  // The ceiling is always last, and `d < cap` avoids listing it twice.
  return [...rungs, cap].map((d) => ({ value: String(d), days: d }));
}

/** The choice a form should start on: the longest thing the tenant permits. */
export function defaultExpiry(maxAgeDays: number | null | undefined): string {
  const all = expiryChoices(maxAgeDays);
  // Always a value in the list: "never" without a ceiling, otherwise the ceiling.
  return maxAgeDays == null ? "" : all[all.length - 1]!.value;
}
