// The /readyz dependency probe, for the stores no request can do without. Each ping races a short timeout so a
// hanging dependency reports false instead of stalling the probe. Only booleans are returned because the
// endpoint is unauthenticated; the reporter gets the error details.
import type { FailureReporter } from './failure-reporter.js'
import { withDeadline } from './with-deadline.js'

export type ReadinessPings = Record<string, () => Promise<void>>
export interface ReadinessResult { ok: boolean; deps: Record<string, boolean> }

export const READINESS_TIMEOUT_MS = 1500

export async function checkReadiness(
  pings: ReadinessPings,
  reporter?: Pick<FailureReporter, 'failed' | 'succeeded'>,
  timeoutMs = READINESS_TIMEOUT_MS,
): Promise<ReadinessResult> {
  const names = Object.keys(pings)
  const results = await Promise.all(
    names.map(async (name) => {
      try {
        await withDeadline(pings[name]!(), timeoutMs, 'readiness ping timeout')
        reporter?.succeeded(name)
        return true
      } catch (err) {
        reporter?.failed(name, err)
        return false
      }
    }),
  )
  const deps = Object.fromEntries(names.map((n, i) => [n, results[i]!]))
  return { ok: results.every(Boolean), deps }
}
