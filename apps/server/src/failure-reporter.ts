// Reports a dependency that keeps failing once, and its recovery once. A single slow check is only logged,
// so error tracking is not filled with one-off timeouts while a real outage still raises exactly one report.
import { captureError } from '@wikistead/hooks'
import { describeFailure } from './search/failure-cause.js'

/** Consecutive failed checks before a report. The same number as the readiness probe's failureThreshold. */
export const FAILURES_TO_REPORT = 3
/** Consecutive good checks before a reported outage counts as over. */
export const SUCCESSES_TO_RECOVER = 3

export interface ReporterLog { warn(obj: object, msg: string): void }

interface State { failures: number; successes: number; since: number; reported: boolean }

export class FailureReporter {
  private readonly states = new Map<string, State>()

  constructor(
    private readonly log: ReporterLog,
    private readonly capture: typeof captureError = captureError,
    private readonly now: () => number = Date.now,
  ) {}

  failed(dep: string, err: unknown): void {
    const s = this.state(dep)
    if (s.failures === 0 && !s.reported) s.since = this.now()
    s.failures++
    s.successes = 0
    // `reason` is a string on purpose: an Error in a warn line is reported by the logger itself.
    this.log.warn({ dep, reason: describeFailure(err), failures: s.failures }, 'dependency check failed')
    if (s.failures < FAILURES_TO_REPORT || s.reported) return
    s.reported = true
    this.capture(new Error(`${dep} failed ${s.failures} checks in a row: ${describeFailure(err)}`, { cause: err }), { worker: 'dependency-check', fingerprint: ['dependency-down', dep] })
  }

  succeeded(dep: string): void {
    const s = this.state(dep)
    s.failures = 0
    if (!s.reported || ++s.successes < SUCCESSES_TO_RECOVER) return
    const downForS = Math.round((this.now() - s.since) / 1000)
    this.states.delete(dep)
    this.log.warn({ dep, downForS }, 'dependency recovered')
    this.capture(new Error(`${dep} recovered after ${downForS} s`), { worker: 'dependency-check', level: 'info', fingerprint: ['dependency-recovered', dep] })
  }

  /** Whether an outage of `dep` has been reported and is not over. */
  isReported(dep: string): boolean {
    return this.states.get(dep)?.reported === true
  }

  private state(dep: string): State {
    let s = this.states.get(dep)
    if (!s) this.states.set(dep, s = { failures: 0, successes: 0, since: 0, reported: false })
    return s
  }
}
