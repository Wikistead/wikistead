// Invites are sent from a click (no form submit), so browser email validation never runs. Deliberately
// loose (not RFC 5322). The server runs the same check.
export function isPlausibleInviteEmail(value: string): boolean {
  if (value === "" || /\s/.test(value)) return false;
  const at = value.indexOf("@");
  if (at <= 0 || at !== value.lastIndexOf("@")) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (!local || !domain) return false;
  const dot = domain.indexOf(".");
  return dot > 0 && dot < domain.length - 1;
}

/** Maximum addresses per invite batch. */
export const MAX_INVITE_BATCH = 50;

/**
 * Splits a pasted list on commas, semicolons and whitespace, strips angle brackets and drops
 * case-insensitive duplicates. Does not validate, so the caller can report bad entries.
 */
export function parseInviteAddresses(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    const value = raw.replace(/^<+|>+$/g, "").trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}
