// Like env-bool.ts's readBoolEnv, for positive integers: a typo such as `AI_TOOL_LOOP_MAX_TURNS=ten`
// fails at startup instead of producing NaN later.

/**
 * Parses a positive-integer environment override. Unset or empty returns `defaultValue`. Otherwise the
 * whole trimmed string must be a base-10 integer (`10abc` is rejected, unlike with parseInt) and at
 * least `min` (default 1). Anything else throws with the variable, value and constraint.
 */
export function readIntEnv(name: string, raw: string | undefined, defaultValue: number, opts: { min?: number } = {}): number {
  if (raw === undefined || raw === '') return defaultValue
  const min = opts.min ?? 1
  const trimmed = raw.trim()
  const n = Number(trimmed)
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`${name}=${raw} is not a valid integer >= ${min}.`)
  }
  return n
}
