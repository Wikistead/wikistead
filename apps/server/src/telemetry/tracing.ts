// OpenTelemetry tracing, off unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
//
// The SDK and exporter are imported dynamically on the enabled branch only: the SDK is heavy to load,
// and an exporter constructed without a URL defaults to localhost:4318. `@opentelemetry/api` is always
// loaded. With no SDK registered its tracer is a no-op, so instrumentation can stay in the code.
//
// Tenant, user, page and space ids are never span attributes: they would expose one tenant's traffic in
// another's traces and have unbounded cardinality. Spans carry route templates, operation names and
// SDK method names instead.
import { context, propagation, trace, SpanKind, SpanStatusCode, type Attributes, type Span } from '@opentelemetry/api'
import type { FastifyInstance } from 'fastify'
import { productName } from '../product-name.js'

/** The one variable that turns tracing on. Read here and nowhere else in this tree. */
export const OTLP_ENDPOINT_ENV = 'OTEL_EXPORTER_OTLP_ENDPOINT'

/** Instrumentation-scope name for every span in this process. It names the component, not the product. */
export const TRACER_NAME = 'server'

/**
 * The default `service.name`: the deployment's product name plus the component. Pass it to the SDK
 * only when OTEL_SERVICE_NAME is empty, since `NodeSDK({ serviceName })` overrides the environment.
 */
export function defaultServiceName(): string {
  return `${productName().toLowerCase().replace(/\s+/g, '-')}-server`
}

/** What `service.name` will be for this environment: the operator's choice, else the default. */
export function serviceNameFor(env: NodeJS.ProcessEnv): string {
  return (env.OTEL_SERVICE_NAME ?? '').trim() || defaultServiceName()
}

/** Logged at boot when tracing stays off, so a mistyped variable is noticed. */
export const TRACING_DISABLED_LINE = `[tracing] disabled: ${OTLP_ENDPOINT_ENV} is unset — spans are not recorded or exported`

export function tracingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  // Reads the property directly so that `scripts/env-catalog.mjs` can find it.
  return (env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '').trim() !== ''
}

/** Where traces go, per the OTLP exporter spec: the signal-specific URL verbatim, else endpoint + `/v1/traces`. */
export function otlpTracesUrl(env: NodeJS.ProcessEnv): string {
  const specific = (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? '').trim()
  if (specific) return specific
  return `${(env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '').trim().replace(/\/+$/, '')}/v1/traces`
}

export interface TracingHandle {
  /** Flushes what is buffered and stops the exporter. Idempotent. */
  shutdown(): Promise<void>
}

/**
 * Starts the SDK, or with the endpoint unset logs once and returns `null`. `spanProcessors` lets tests
 * use an in-memory exporter through the same `NodeSDK` setup.
 */
export async function startTracing(
  env: NodeJS.ProcessEnv = process.env,
  opts: { log?: (line: string) => void; spanProcessors?: unknown[] } = {},
): Promise<TracingHandle | null> {
  const log = opts.log ?? ((line: string) => console.log(line))
  if (!tracingEnabled(env) && !opts.spanProcessors) {
    log(TRACING_DISABLED_LINE)
    return null
  }
  // Loaded only on this branch (see the header).
  const [{ NodeSDK }, { OTLPTraceExporter }] = await Promise.all([
    import('@opentelemetry/sdk-node'),
    import('@opentelemetry/exporter-trace-otlp-http'),
  ])
  // Pass the URL explicitly from `env`. Otherwise the exporter reads `process.env`. Headers, timeout
  // and OTEL_SERVICE_NAME are still read by the SDK.
  type Processors = NonNullable<ConstructorParameters<typeof NodeSDK>[0]>['spanProcessors']
  const named = (env.OTEL_SERVICE_NAME ?? '').trim() ? {} : { serviceName: defaultServiceName() }
  const sdk = new NodeSDK(
    opts.spanProcessors
      ? { ...named, spanProcessors: opts.spanProcessors as Processors }
      : { ...named, traceExporter: new OTLPTraceExporter({ url: otlpTracesUrl(env) }) },
  )
  sdk.start()
  log(`[tracing] enabled: exporting spans to ${opts.spanProcessors ? '(test processor)' : otlpTracesUrl(env)}`)
  let stopped: Promise<void> | null = null
  return {
    shutdown: () => (stopped ??= sdk.shutdown()),
  }
}

/**
 * Runs `fn` inside a span. The span always ends. An exception marks it as an error and is rethrown.
 * With no SDK started nothing is recorded.
 */
export async function withSpan<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>, kind: SpanKind = SpanKind.INTERNAL): Promise<T> {
  return trace.getTracer(TRACER_NAME).startActiveSpan(name, { kind, attributes }, async (span) => {
    try {
      return await fn(span)
    } catch (e) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: e instanceof Error ? e.message : String(e) })
      if (e instanceof Error) span.recordException(e)
      throw e
    } finally {
      span.end()
    }
  })
}

declare module 'fastify' {
  interface FastifyRequest {
    /** The span that covers this request, from first hook to last byte. */
    otelSpan?: Span
  }
}

/**
 * One span per request, opened in the first `onRequest` hook and closed in `onResponse`.
 *
 * Calling `done` inside `context.with(...)` makes the request span active for every later hook and the
 * handler, so nested `withSpan` calls are parented automatically. The route template is only known
 * after routing, so it is set at response time. Unmatched requests carry only the method.
 */
export function registerRequestSpans(app: FastifyInstance): void {
  const tracer = trace.getTracer(TRACER_NAME)
  app.addHook('onRequest', (req, _reply, done) => {
    // Honour an inbound W3C `traceparent`.
    const parent = propagation.extract(context.active(), req.headers)
    const span = tracer.startSpan(
      `${req.method} request`,
      { kind: SpanKind.SERVER, attributes: { 'http.request.method': req.method } },
      parent,
    )
    req.otelSpan = span
    context.with(trace.setSpan(parent, span), done)
  })
  app.addHook('onResponse', async (req, reply) => {
    const span = req.otelSpan
    if (!span) return
    const route = req.routeOptions?.url
    if (route) {
      span.updateName(`${req.method} ${route}`)
      span.setAttribute('http.route', route)
    }
    span.setAttribute('http.response.status_code', reply.statusCode)
    if (reply.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR })
    span.end()
  })
  app.addHook('onError', async (req, _reply, err) => {
    req.otelSpan?.recordException(err)
  })
}
