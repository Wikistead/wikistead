// The mass-delete guard is stored as a shrink ratio r (refuse a publish shorter than r x published
// length) and shown as the removable percentage, (1 - r) x 100.

/** The percentage a stored ratio stands for, or null when the guard is off. */
export function ratioToPercent(ratio: number | null | undefined): number | null {
  return ratio == null ? null : Math.round((1 - ratio) * 10000) / 100;
}

/** The input text for a stored ratio ("" when the guard is off). */
export function ratioToPercentText(ratio: number | null | undefined): string {
  const p = ratioToPercent(ratio);
  return p == null ? "" : String(p);
}

/**
 * Parse the input: "" is off (null), 0 to <100 becomes a ratio, anything else is `undefined` (invalid).
 * 100 is rejected because ratio 0 means off on the server.
 */
export function percentTextToRatio(text: string): number | null | undefined {
  const s = text.trim();
  if (s === "") return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n >= 100) return undefined;
  return Math.round((100 - n) * 100) / 10000;
}
