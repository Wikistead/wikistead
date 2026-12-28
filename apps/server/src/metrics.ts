// Prometheus endpoint on its own listener. Not a route on the tenant app (its ingress is public and
// its auth hook expects a session) and not on the operator console (an optional process).
// The port is not published by the ingress and is bearer-token gated (SHA-256 digests compared
// with `timingSafeEqual`). Without METRICS_TOKEN the listener does not start, and startup logs
// that, since a 404 looks the same as a wrong token from outside.
import Fastify, { type FastifyInstance } from 'fastify'
import { captureFastifyErrors, readIntEnv } from '@wikistead/hooks'
import { createHash, timingSafeEqual } from 'node:crypto'
import { Registry, Histogram, Counter, Gauge, collectDefaultMetrics } from 'prom-client'

/** The process-wide registry every instrument registers on. */
export const metricsRegistry = new Registry()
collectDefaultMetrics({ register: metricsRegistry })

// Labels are bounded: route template (never the literal path), method and status class. No
// tenant, user or page ids, which would grow without bound and leak per-workspace traffic.
// Unmatched requests share the `(unmatched)` route.
const REQUEST_LABELS = ['route', 'method', 'status_class'] as const

// No product prefix: names follow Prometheus conventions (`http_server_*`).
export const httpRequestDuration = new Histogram({
  name: 'http_server_request_duration_seconds',
  help: 'Time to answer an HTTP request, by route template, method and status class.',
  labelNames: REQUEST_LABELS,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [metricsRegistry],
})

export const httpRequestsTotal = new Counter({
  name: 'http_server_requests_total',
  help: 'HTTP requests answered, by route template, method and status class.',
  labelNames: REQUEST_LABELS,
  registers: [metricsRegistry],
})

export const UNMATCHED_ROUTE = '(unmatched)'

// Turn count and duration of the AI tool loop, used to calibrate DEFAULT_MAX_TURNS and
// DEFAULT_DEADLINE_MS in ai/tool-loop.ts. `provider` is the only label.
const AI_TOOL_LOOP_LABELS = ['provider'] as const

export const aiToolLoopRoundTripDuration = new Histogram({
  name: 'ai_tool_loop_round_trip_duration_seconds',
  help: 'Time for one tool-loop turn\'s upstream request/response round trip, by provider.',
  labelNames: AI_TOOL_LOOP_LABELS,
  buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30, 60],
  registers: [metricsRegistry],
})

export const aiToolLoopStoppedReasonTotal = new Counter({
  name: 'ai_tool_loop_stopped_reason_total',
  help: 'Tool-loop invocations, by provider and the reason the loop stopped (end_turn/max_turns/deadline/authz_denied).',
  labelNames: [...AI_TOOL_LOOP_LABELS, 'stopped_reason'],
  registers: [metricsRegistry],
})

/** Set by search/health.ts. Search is not part of readiness, so this is what an alert reads. */
export const searchUp = new Gauge({
  name: 'search_up',
  help: 'Whether the last background check of the search engine passed (1) or failed (0).',
  registers: [metricsRegistry],
})

/** A counter another package registers on this process's registry, without depending on prom-client itself. */
export interface HostCounter<L extends string> {
  inc(labels: Record<L, string>): void
  /** The current value for one label set, or undefined when that series does not exist. For tests and diagnostics. */
  value(labels: Record<L, string>): Promise<number | undefined>
}

/**
 * Adds a counter to this process's `/metrics`. Same label rule: bounded, process-level values only,
 * never a tenant, account, address or IP.
 *
 * `initial` label sets are exported at 0 so `increase(...)` alerts fire on the first event after a
 * restart and `absent()` can tell "nothing happened" from "not scraped".
 */
export function registerHostCounter<L extends string>(opts: {
  name: string
  help: string
  labelNames: readonly L[]
  initial?: readonly Record<L, string>[]
}): HostCounter<L> {
  const counter = new Counter({ name: opts.name, help: opts.help, labelNames: [...opts.labelNames], registers: [metricsRegistry] })
  for (const labels of opts.initial ?? []) counter.inc(labels, 0)
  return {
    inc: (labels) => counter.inc(labels),
    value: async (labels) => {
      const { values } = await counter.get()
      const want = Object.entries(labels)
      return values.find((v) => want.every(([k, val]) => (v.labels as Record<string, string | number | undefined>)[k] === val))?.value
    },
  }
}

/**
 * A gauge computed at scrape time by another package, under the same label rule. An empty `collect`
 * result exports no samples, so the gauge can be registered before its source exists.
 */
export function registerHostGauge<L extends string>(opts: {
  name: string
  help: string
  labelNames: readonly L[]
  collect: () => Promise<readonly { labels: Record<L, string>; value: number }[]>
}): void {
  new Gauge({
    name: opts.name,
    help: opts.help,
    labelNames: [...opts.labelNames],
    registers: [metricsRegistry],
    async collect() {
      const samples = await opts.collect()
      this.reset()
      for (const s of samples) this.set(s.labels, s.value)
    },
  })
}

/** Observe every answered request on `app`. Called once from buildApp, which a test covers. */
export function instrumentRequests(app: FastifyInstance): void {
  app.addHook('onResponse', async (req, reply) => {
    const labels = {
      route: req.routeOptions?.url ?? UNMATCHED_ROUTE,
      method: req.method,
      status_class: `${Math.floor(reply.statusCode / 100)}xx`,
    }
    httpRequestDuration.observe(labels, reply.elapsedTime / 1000)
    httpRequestsTotal.inc(labels)
  })
}

export const METRICS_PORT_DEFAULT = 9464
/** The listener's port. A blank METRICS_PORT is the default, not port 0 (a random one). */
export const metricsPort = (raw: string | undefined): number => readIntEnv('METRICS_PORT', raw, METRICS_PORT_DEFAULT)

/** Constant-time bearer comparison: both sides hashed so the buffers always have equal length. */
export function bearerMatches(presented: string | undefined, expected: string): boolean {
  if (!presented) return false
  const a = createHash('sha256').update(presented).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

export interface MetricsAppOpts {
  /** METRICS_TOKEN; empty/undefined means the feature is off and `/metrics` does not exist. */
  token: string | undefined
  registry?: Registry
}

/**
 * With a token, `GET /metrics` returns the Prometheus text format to a matching bearer and 401
 * otherwise (missing and wrong tokens get the same answer). Without a token the route does not
 * exist and Fastify returns 404.
 */
export function buildMetricsApp(opts: MetricsAppOpts): FastifyInstance {
  const app = Fastify({ logger: false })
  captureFastifyErrors(app) // report a 5xx thrown out of a route, since this app has no logger to see it
  const registry = opts.registry ?? metricsRegistry
  const token = opts.token?.trim()
  if (!token) return app

  app.get('/metrics', async (req, reply) => {
    const auth = req.headers.authorization
    const presented = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : undefined
    if (!bearerMatches(presented, token)) {
      await reply.code(401).send({})
      return
    }
    reply.type(registry.contentType)
    return registry.metrics()
  })
  return app
}

/**
 * Start the listener when configured, otherwise log that metrics are disabled. Returns the app, or
 * null when disabled.
 */
export async function startMetricsListener(
  // The caller reads `process.env.METRICS_TOKEN` / `METRICS_PORT` itself (server.ts) so the env
  // catalogue tests, which look for literal `process.env.NAME` reads, can find them.
  opts: { token: string | undefined; port: string | undefined },
  log: (msg: string) => void,
): Promise<FastifyInstance | null> {
  const token = opts.token?.trim()
  if (!token) {
    log('metrics: disabled — METRICS_TOKEN is unset, so /metrics is not registered and its listener is not started')
    return null
  }
  const port = metricsPort(opts.port)
  const app = buildMetricsApp({ token })
  await app.listen({ port, host: '0.0.0.0' })
  log(`metrics: listening on :${port} (bearer-gated; not published by the ingress)`)
  return app
}
