// Reports batch checks where the store failed to answer some ids. Those ids are denied, which
// looks the same to the user as a page they cannot see, so operators need a record of it.
//
// The package has no logger, so the application registers a sink. The sink's return value is ignored
// and its exceptions are swallowed, so reporting can never change an authorization result.

/** One batch in which the store did not answer for every id on the first, widest attempt. */
export interface AuthzDegradation {
  /** The FGA relation checked. Operator-facing only. */
  relation: string
  /** `page` or `space`. */
  resourceType: string
  /** Ids in the batch, counted before authorization. Must not reach a response body. */
  candidates: number
  /** Ids the store did not answer, which were therefore denied. */
  unanswered: number
  /** Ids unanswered at first but answered by the narrower retry. A rising count means the store is near its deadline. */
  recovered: number
  /**
   * The store's error for the first failure (typically `deadline_exceeded`), or a fixed message
   * when the response simply omitted the ids.
   */
  firstError: string
}

export type AuthzDegradationSink = (d: AuthzDegradation) => void

let _sink: AuthzDegradationSink | null = null

export function registerAuthzDegradationSink(sink: AuthzDegradationSink): void { _sink = sink }

/** For tests, and for a composition root that tears itself down. */
export function resetAuthzDegradationSink(): void { _sink = null }

/** Whether a sink is registered. Checked at boot. */
export function hasAuthzDegradationSink(): boolean { return _sink !== null }

/**
 * Report a degraded batch. Never throws: a failing sink must not turn a degraded read into a
 * failed one.
 */
export function reportAuthzDegradation(d: AuthzDegradation): void {
  if (!_sink) return
  try { _sink(d) } catch { /* ignore */ }
}
