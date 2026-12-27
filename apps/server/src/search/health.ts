// Whether search works, checked in the background. Search is optional to serving a page, so it never decides
// readiness. An outage shows here instead: the `search_up` metric, one error report, and /readyz's `deps`.
import { captureError } from '@wikistead/hooks'
import type { SearchDriver } from './driver.js'
import { FailureReporter, type ReporterLog } from '../failure-reporter.js'
import { searchUp } from '../metrics.js'
import { withDeadline } from '../with-deadline.js'
import { describeFailure } from './failure-cause.js'

const CHECK_INTERVAL_MS = 10_000
// Startup waits this long for the index settings, then serves without them. Below the liveness probe's 30 s.
const STARTUP_WAIT_MS = 10_000
// Failures of real work while the check itself passes, for example a full disk that still answers reads.
const WORK_FAILURES_TO_REPORT = 3
const WORK_WINDOW_MS = 10 * 60_000

export class SearchHealth {
  private configured = false
  private running: Promise<void> | null = null
  private workFailures: number[] = []
  private ok = true

  constructor(
    private readonly driver: SearchDriver,
    private readonly log: ReporterLog,
    private readonly reporter: FailureReporter = new FailureReporter(log),
    private readonly capture: typeof captureError = captureError,
    private readonly now: () => number = Date.now,
  ) {}

  /** The result of the last check. */
  get up(): boolean { return this.ok }

  /** First set-up at boot. Never throws, and a slow engine does not hold the boot past `waitMs`. */
  async start(waitMs = STARTUP_WAIT_MS): Promise<void> {
    await withDeadline(this.check(), waitMs).catch(() => {
      this.set(false)
      this.log.warn({ dep: 'search', waitMs }, 'search is not ready; starting without it')
    })
  }

  /** Repeats the check. Call from the server entry so tests spawn no timer. */
  startTimer(intervalMs = CHECK_INTERVAL_MS): () => void {
    const timer = setInterval(() => { void this.check() }, intervalMs)
    timer.unref?.()
    return () => clearInterval(timer)
  }

  /** One check. Sets the index up when it is missing its settings. Overlapping calls share one run. */
  check(): Promise<void> {
    this.running ??= this.run().finally(() => { this.running = null })
    return this.running
  }

  /** Called when a search or an index write could not be served. */
  workFailed(err: unknown): void {
    this.log.warn({ dep: 'search', reason: describeFailure(err) }, 'search is unavailable')
    if (this.reporter.isReported('search')) return // the outage is already reported
    const now = this.now()
    this.workFailures = [...this.workFailures.filter((t) => now - t < WORK_WINDOW_MS), now]
    // Exactly at the threshold: one report until the window empties again.
    if (this.workFailures.length === WORK_FAILURES_TO_REPORT) this.capture(err, { worker: 'search', fingerprint: ['search-work-failing'] })
  }

  private async run(): Promise<void> {
    try {
      if (!this.configured || (await this.driver.checkIndex?.()) === false) {
        await this.driver.ensureIndex()
        this.configured = true
      }
      this.set(true)
      this.reporter.succeeded('search')
    } catch (err) {
      this.set(false)
      this.reporter.failed('search', err)
    }
  }

  private set(up: boolean): void {
    this.ok = up
    searchUp.set(up ? 1 : 0)
  }
}
