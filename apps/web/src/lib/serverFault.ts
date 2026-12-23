/**
 * True when the server failed (5xx) or the request never completed, as opposed to a 4xx answer about
 * the user. Sign-in keeps these apart so an outage is not shown as a wrong password.
 */
export function isServerFault(res: Response | null | undefined): boolean {
  return !res || res.status >= 500
}

/**
 * Carries the HTTP status on a rejected react-query `queryFn`, so a 404 can be told apart from a
 * request that never completed.
 */
export class HttpStatusError extends Error {
  readonly status: number
  constructor(status: number) {
    super(String(status))
    this.name = 'HttpStatusError'
    this.status = status
  }
}

/**
 * An error without a status means the request never completed, so it counts as a server fault.
 * `.status` is read structurally. Vite dev can duplicate classes across chunks, which breaks
 * `instanceof`, and `ApiError` (data/apiClient.ts) also carries a numeric `status`.
 */
export function isServerFaultError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null | undefined)?.status
  return typeof status !== 'number' || status >= 500
}

/** The outcome of a load: loaded, server unavailable, or not found. */
export type LoadVerdict = 'ok' | 'unavailable' | 'notfound'

export function loadVerdict(isError: boolean, err: unknown): LoadVerdict {
  if (!isError) return 'ok'
  return isServerFaultError(err) ? 'unavailable' : 'notfound'
}
