// Pure soft-cap and alert-threshold decisions for metered usage. The usage ledger and
// the callers (ai.tokens, storage.bytes) live elsewhere.

export interface AllowanceDecision {
  // Whether more may be consumed now. Check before consuming.
  allowed: boolean
  usage: number
  // Infinity = no cap.
  cap: number
  // Never negative, and Infinity when uncapped.
  remaining: number
}

// New consumption is refused once usage reaches the cap. Existing data is never touched.
export function decideAllowance(usage: number, cap: number): AllowanceDecision {
  if (!(cap >= 0)) cap = 0 // NaN/negative cap → treat as 0 (fail closed: refuse new consumption)
  const uncapped = cap === Infinity
  return {
    allowed: uncapped || usage < cap,
    usage,
    cap,
    remaining: uncapped ? Infinity : Math.max(0, cap - usage),
  }
}

// Thresholds (fractions of the cap, e.g. 0.8, 1.0) crossed when usage moves from `prev` to `next`:
// above `prev` and at or below `next`. The caller deduplicates per period. Never alerts when uncapped.
export function crossedThresholds(prev: number, next: number, cap: number, thresholds: number[]): number[] {
  if (!(cap > 0) || cap === Infinity || next <= prev) return []
  const seen = new Set<number>()
  const out: number[] = []
  for (const t of thresholds) {
    if (seen.has(t)) continue
    seen.add(t)
    const mark = t * cap
    if (mark > prev && mark <= next) out.push(t)
  }
  return out
}
