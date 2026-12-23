// The /readyz dependency probe. Each ping races a short timeout so a hanging dependency reports false
// instead of stalling the probe. Only booleans are returned because the endpoint is unauthenticated;
// the caller logs the error details.

export type ReadinessPings = Record<string, () => Promise<void>>
export interface ReadinessResult { ok: boolean; deps: Record<string, boolean> }

export const READINESS_TIMEOUT_MS = 1500

export async function checkReadiness(
  pings: ReadinessPings,
  onFail?: (dep: string, err: unknown) => void,
  timeoutMs = READINESS_TIMEOUT_MS,
): Promise<ReadinessResult> {
  const names = Object.keys(pings)
  const results = await Promise.all(
    names.map(async (name) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          pings[name]!(),
          new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('readiness ping timeout')), timeoutMs) }),
        ])
        return true
      } catch (err) {
        onFail?.(name, err)
        return false
      } finally {
        clearTimeout(timer)
      }
    }),
  )
  const deps = Object.fromEntries(names.map((n, i) => [n, results[i]!]))
  return { ok: results.every(Boolean), deps }
}
