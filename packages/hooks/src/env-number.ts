// Reads integer settings from the environment, in one place for every service. A typo such as
// `AI_TOOL_LOOP_MAX_TURNS=ten` is refused with the name of the variable instead of becoming NaN.

/**
 * Parses a positive-integer environment override. Unset or blank returns `defaultValue`. Otherwise the
 * whole trimmed string must be a base-10 integer (`10abc` is rejected, unlike with parseInt) and at
 * least `min` (default 1). Anything else throws with the variable, value and constraint.
 */
export function readIntEnv(name: string, raw: string | undefined, defaultValue: number, opts: { min?: number } = {}): number {
  const trimmed = raw?.trim()
  if (!trimmed) return defaultValue
  const min = opts.min ?? 1
  const n = Number(trimmed)
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`${name}=${raw} is not a valid integer >= ${min}.`)
  }
  return n
}
