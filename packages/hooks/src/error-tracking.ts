// Opt-in error reporting (Sentry). Without a DSN the SDK is never imported and `captureError` is a
// no-op. Errors only: no tracing, profiling, replay or breadcrumbs, and no default integrations, so
// it does not interfere with the server's OpenTelemetry setup.
//
// Errors are captured from: `bootErrorTracking(service)` in every entrypoint (checked by
// `pnpm lint:error-capture`), Errors passed to console.error/warn, pino logs at warn or above,
// Fastify 5xx responses, non-zero job exits, and explicit `captureError` calls. Each Error is sent once.
import { redactEvent, type RedactableEvent } from './error-redact.js'

export interface ErrorTrackingOptions {
  /** Which process this is (`server`, `collab`, `operator-console`, `migrate`, `job:<name>`), as a tag. */
  service: string
  dsn: string | undefined
  environment?: string | undefined
  release?: string | undefined
  log?: (msg: string) => void
}

export interface ErrorContext {
  /** Opaque tenant id, attached as a tag and nothing else about the tenant. */
  tenantId?: string | undefined
  /** Route template (`/pages/:id`), never a concrete URL. */
  route?: string | undefined
  /** Background worker / job name. */
  worker?: string | undefined
  /** `warning` for a failure the code logged at warn level and carried on from, `info` for a recovery. Default `error`. */
  level?: 'error' | 'warning' | 'info' | undefined
  /** Groups reports by this key. Without it, everything sent from one line of code is one issue. */
  fingerprint?: string[] | undefined
}

type SentryModule = typeof import('@sentry/node')
let sentry: SentryModule | null = null
let started: Promise<boolean> | null = null
// Errors already sent: the console tap, the pino hook and an explicit call can all see the same object.
let reported = new WeakSet<object>()

export function errorTrackingEnabled(): boolean {
  return sentry !== null
}

/** Starts reporting when a DSN is given. Otherwise resolves false and loads nothing. */
export async function initErrorTracking(opts: ErrorTrackingOptions): Promise<boolean> {
  const log = opts.log ?? ((m: string) => console.log(m))
  const dsn = (opts.dsn ?? '').trim()
  if (dsn === '') {
    log('[error-tracking] disabled: SENTRY_DSN is unset — no error is reported')
    return false
  }
  const S = await import('@sentry/node')
  S.init({
    dsn,
    environment: (opts.environment ?? '').trim() || undefined,
    release: (opts.release ?? '').trim() || undefined,
    // Errors only: no traces, no profiles, no breadcrumbs, no auto-instrumentation.
    sendDefaultPii: false,
    skipOpenTelemetrySetup: true,
    defaultIntegrations: false,
    integrations: [S.onUncaughtExceptionIntegration(), S.onUnhandledRejectionIntegration()],
    maxBreadcrumbs: 0,
    beforeSend: (event) => redactEvent(event as unknown as RedactableEvent) as unknown as typeof event,
    initialScope: { tags: { service: opts.service } },
  })
  sentry = S
  installConsoleTap()
  log('[error-tracking] enabled: unhandled exceptions, 5xx responses and background-job failures are reported (redacted)')
  return true
}

/**
 * The one boot call every process entrypoint makes. Reads SENTRY_DSN / SENTRY_ENVIRONMENT / GIT_SHA, so no entrypoint
 * copies the wiring. Idempotent: a wrapper (gated-run) and the script it loads may both call it, and the first wins.
 * A `job:` service also reports a run that ends with a non-zero exit code, since a job's failures usually become
 * `process.exitCode = 1` with no exception thrown.
 */
export function bootErrorTracking(service: string, env: Record<string, string | undefined> = proc().env): Promise<boolean> {
  if (started) return started
  started = initErrorTracking({ service, dsn: env.SENTRY_DSN, environment: env.SENTRY_ENVIRONMENT, release: env.GIT_SHA })
  if (service.startsWith('job:')) {
    let done = false
    proc().on('beforeExit', (code: number) => {
      if (done || !code || !sentry) return
      done = true // beforeExit fires again once the flush below drains. Report once
      captureError(new Error(`${service} exited with code ${code}`), { worker: service.slice(4) })
      void flushErrorTracking()
    })
  }
  return started
}

// This package has no Node typings, so this declares the part of `process` the boot helper uses.
interface ProcessSlice {
  env: Record<string, string | undefined>
  on(event: 'beforeExit', fn: (code: number) => void): unknown
}
const proc = (): ProcessSlice => (globalThis as unknown as { process: ProcessSlice }).process

function isError(v: unknown): v is Error {
  return v instanceof Error || Object.prototype.toString.call(v) === '[object Error]'
}

/** Picks the Error out of a log call's arguments: the value itself, or an `{ err }` / `{ error }` field. */
export function errorInLogArgs(args: readonly unknown[]): Error | null {
  for (const a of args) {
    if (isError(a)) return a
    if (a && typeof a === 'object') {
      const o = a as { err?: unknown; error?: unknown }
      if (isError(o.err)) return o.err
      if (isError(o.error)) return o.error
    }
  }
  return null
}

let tapped = false
/**
 * Reports Errors passed to console.error (and console.warn, at level `warning`), which is how background
 * workers and Hocuspocus log failures. Only the Error is sent, never the console text. Deferred one
 * microtask so an explicit `captureError(err, ctx)` right after the log call wins and keeps its tags.
 */
function installConsoleTap(): void {
  if (tapped) return
  tapped = true
  const error = console.error.bind(console)
  const warn = console.warn.bind(console)
  console.error = (...args: unknown[]) => {
    error(...args)
    const err = errorInLogArgs(args)
    if (err) queueMicrotask(() => captureError(err))
  }
  console.warn = (...args: unknown[]) => {
    warn(...args)
    const err = errorInLogArgs(args)
    if (err) queueMicrotask(() => captureError(err, { level: 'warning' }))
  }
}

/**
 * pino `hooks.logMethod`: an Error logged at warn level or above (`req.log.error({ err }, ...)`) is reported, a warn at
 * level `warning`. pino's numeric levels: 40 warn, 50 error, 60 fatal.
 */
export function pinoErrorCaptureHook(this: unknown, args: unknown[], method: (...a: unknown[]) => void, level: number): void {
  if (level >= 40) {
    const err = errorInLogArgs(args)
    if (err) captureError(err, level >= 50 ? {} : { level: 'warning' })
  }
  method.apply(this, args)
}

/** The structural slice of a Fastify instance this needs, so the hooks package does not depend on Fastify. */
export interface ErrorHookHost {
  addHook(name: 'onError', fn: (req: { routeOptions?: { url?: string } }, reply: unknown, err: unknown) => Promise<void>): unknown
}

/** Reports a 5xx thrown out of any route of `app`. Call right after constructing a Fastify instance. */
export function captureFastifyErrors(app: ErrorHookHost): void {
  app.addHook('onError', async (req, _reply, err) => {
    const status = (err as { statusCode?: number } | null)?.statusCode ?? 500
    if (status >= 500) captureError(err, { route: req.routeOptions?.url })
  })
}

/** Reports one error. Never throws or blocks, and is a no-op when reporting is off. */
export function captureError(err: unknown, ctx: ErrorContext = {}): void {
  const S = sentry
  if (!S) return
  if (err !== null && typeof err === 'object') {
    if (reported.has(err)) return
    reported.add(err)
  }
  try {
    S.withScope((scope) => {
      if (ctx.tenantId) scope.setTag('tenant_id', ctx.tenantId)
      if (ctx.route) scope.setTag('route', ctx.route)
      if (ctx.worker) scope.setTag('worker', ctx.worker)
      if (ctx.level === 'warning' || ctx.level === 'info') scope.setLevel(ctx.level)
      if (ctx.fingerprint) scope.setFingerprint(ctx.fingerprint)
      S.captureException(err)
    })
  } catch {
    /* reporting must never take the caller down */
  }
}

/** Tests only: forget which errors were already reported. */
export function resetReportedErrorsForTests(): void {
  reported = new WeakSet<object>()
}

/** Flushes buffered events (bounded). Call before a deliberate exit. */
export async function flushErrorTracking(timeoutMs = 2000): Promise<void> {
  if (sentry) await sentry.flush(timeoutMs).catch(() => false)
}
