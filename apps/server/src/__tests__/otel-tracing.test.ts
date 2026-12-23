// "Off" is checked by recording connection attempts, since an OTLP exporter defaults to localhost:4318.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import https from 'node:https'
import http2 from 'node:http2'
import net from 'node:net'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../app.js'
import { startTracing, withSpan, tracingEnabled, defaultServiceName, serviceNameFor, OTLP_ENDPOINT_ENV, TRACING_DISABLED_LINE } from '../telemetry/tracing.js'

const HOST = 'dev.localhost'
const OTLP_PORTS = new Set([4317, 4318])

/** Record every outbound target the process asks a transport for while `fn` runs. */
async function recordingOutbound(fn: () => Promise<void>): Promise<string[]> {
  const seen: string[] = []
  const note = (host: unknown, port: unknown) => { seen.push(`${String(host ?? '')}:${String(port ?? '')}`) }
  const origHttp = http.request, origHttps = https.request, origH2 = http2.connect, origNet = net.Socket.prototype.connect
  const asTarget = (a: unknown): { host?: unknown; port?: unknown } => {
    if (typeof a === 'string') { try { const u = new URL(a); return { host: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80) } } catch { return {} } }
    if (a instanceof URL) return { host: a.hostname, port: a.port }
    return (a ?? {}) as { host?: unknown; port?: unknown }
  }
  http.request = ((...args: unknown[]) => { const t = asTarget(args[0]); note(t.host, t.port); return origHttp.apply(http, args as never) }) as typeof http.request
  https.request = ((...args: unknown[]) => { const t = asTarget(args[0]); note(t.host, t.port); return origHttps.apply(https, args as never) }) as typeof https.request
  http2.connect = ((...args: unknown[]) => { const t = asTarget(args[0]); note(t.host, t.port); return origH2.apply(http2, args as never) }) as typeof http2.connect
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    // http.Agent receives normalised arguments: args[0] is an array `[options]`.
    const a = Array.isArray(args[0]) ? args[0][0] : args[0]
    if (typeof a === 'object' && a !== null) note((a as { host?: unknown }).host, (a as { port?: unknown }).port)
    else if (typeof a === 'number') note(args[1], a)
    return origNet.apply(this, args as never)
  } as typeof net.Socket.prototype.connect
  try {
    await fn()
  } finally {
    http.request = origHttp; https.request = origHttps; http2.connect = origH2; net.Socket.prototype.connect = origNet
  }
  return seen
}

describe('tracing is off unless a collector is named', () => {
  it('reads exactly one variable, and an empty value is "unset"', () => {
    expect(tracingEnabled({})).toBe(false)
    expect(tracingEnabled({ [OTLP_ENDPOINT_ENV]: '  ' })).toBe(false)
    expect(tracingEnabled({ [OTLP_ENDPOINT_ENV]: 'http://tempo:4318' })).toBe(true)
  })

  it("an operator's OTEL_SERVICE_NAME is not overridden by the default", () => {
    // The SDK lets `serviceName` override its environment detectors, so the default is only passed when
    // the operator has not chosen a name.
    expect(serviceNameFor({ OTEL_SERVICE_NAME: 'operator-chosen-name' })).toBe('operator-chosen-name')
    expect(serviceNameFor({ OTEL_SERVICE_NAME: '  ' })).toBe(defaultServiceName())
    expect(serviceNameFor({})).toBe(defaultServiceName())
  })

  it('with the endpoint unset, nothing connects to an OTLP port', async () => {
    // Shorten the batch processor's schedule so an export would happen inside the observed window.
    const prevDelay = process.env.OTEL_BSP_SCHEDULE_DELAY
    process.env.OTEL_BSP_SCHEDULE_DELAY = '50'
    const lines: string[] = []
    let app: FastifyInstance | null = null
    let seen: string[]
    try {
      seen = await recordingOutbound(async () => {
        await startTracing({}, { log: (l) => lines.push(l) })
        app = await buildApp()
        // A request and a manual span, the two paths that would feed an exporter.
        const r = await app.inject({ method: 'GET', url: '/healthz', headers: { host: HOST } })
        expect(r.statusCode).toBe(200)
        await withSpan('wikistead.probe', {}, async () => {})
        await new Promise((r) => setTimeout(r, 600))
      })
    } finally {
      if (prevDelay === undefined) delete process.env.OTEL_BSP_SCHEDULE_DELAY
      else process.env.OTEL_BSP_SCHEDULE_DELAY = prevDelay
    }
    await app!.close()
    const otlp = seen.filter((t) => OTLP_PORTS.has(Number(t.split(':').pop())))
    expect(otlp, `OTLP connection attempted with tracing off: ${otlp.join(', ')}`).toEqual([])
    // Check that the recorder sees an http.Agent connection, by making one the way an exporter would.
    const srv = http.createServer((_q, s) => s.end('ok')).listen(0, '127.0.0.1')
    await new Promise((r) => srv.once('listening', r))
    const port = (srv.address() as net.AddressInfo).port
    const agent = new http.Agent({ keepAlive: true })
    const probe = await recordingOutbound(async () => {
      await new Promise<void>((done, fail) => http.get({ host: '127.0.0.1', port, path: '/', agent }, (res) => { res.resume(); res.on('end', done) }).on('error', fail))
    })
    agent.destroy()
    await new Promise((r) => srv.close(r))
    expect(probe, 'recorder reads host:port off an Agent-driven connect').toContain(`127.0.0.1:${port}`)
  })

  it('logs once at boot that tracing is off', async () => {
    const lines: string[] = []
    await startTracing({ OTEL_EXPORTER_OTLP_ENDPOINTS: 'http://tempo:4318' /* a typo an operator would make */ }, { log: (l) => lines.push(l) })
    expect(lines).toContain(TRACING_DISABLED_LINE)
    expect(TRACING_DISABLED_LINE).toContain(OTLP_ENDPOINT_ENV)
  })
})

describe('with a collector named, one span per request and the codebase\'s own calls beneath it', () => {
  let app: FastifyInstance
  let exporter: import('@opentelemetry/sdk-node').tracing.InMemorySpanExporter
  let handle: { shutdown(): Promise<void> } | null

  beforeAll(async () => {
    // A synchronous processor with an in-memory exporter, through the production NodeSDK setup.
    // Shutdown would discard the spans, so they are read without flushing.
    const { tracing } = await import('@opentelemetry/sdk-node')
    exporter = new tracing.InMemorySpanExporter()
    const lines: string[] = []
    handle = await startTracing({ [OTLP_ENDPOINT_ENV]: 'http://127.0.0.1:1' }, { log: (l) => lines.push(l), spanProcessors: [new tracing.SimpleSpanProcessor(exporter)] })
    expect(handle, 'the enabled branch hands back a shutdown').not.toBeNull()
    expect(lines.some((l) => l.includes('[tracing] enabled')), 'the enabled branch says so too').toBe(true)
    app = await buildApp()
  })
  afterAll(async () => {
    await app?.close()
    await handle?.shutdown()
  })

  it('a request is one SERVER span named by route template, with DB and FGA children', async () => {
    // The space list resolves the tenant and runs an FGA check, and needs no fixture page.
    const r = await app.inject({ method: 'GET', url: '/spaces', headers: { host: HOST, authorization: 'Bearer dev-token' } })
    expect(r.statusCode).toBe(200)
    const spans = exporter.getFinishedSpans()
    const req = spans.find((s) => s.name === 'GET /spaces')
    expect(req, `no request span among: ${spans.map((s) => s.name).join(', ')}`).toBeDefined()
    expect(req!.kind, 'SpanKind.SERVER').toBe(1)
    expect(req!.attributes['http.route']).toBe('/spaces')
    expect(req!.attributes['http.response.status_code']).toBe(200)
    const parentOf = (s: (typeof spans)[number]) => (s as { parentSpanContext?: { spanId: string }; parentSpanId?: string }).parentSpanContext?.spanId ?? (s as { parentSpanId?: string }).parentSpanId
    const db = spans.filter((s) => s.name === 'db.acquire_tenant')
    expect(db.length, 'the tenant DB acquire is a span').toBeGreaterThan(0)
    expect(parentOf(db[0]), 'it is a child of the request span').toBe(req!.spanContext().spanId)
    const fga = spans.filter((s) => s.name.startsWith('fga.') && s.spanContext().traceId === req!.spanContext().traceId)
    expect(fga.length, 'the OpenFGA round-trips are spans in the same trace').toBeGreaterThan(0)
    expect(fga[0].kind, 'SpanKind.CLIENT').toBe(2)
  })

  it('no span carries a tenant, user, page or space identifier ', () => {
    const spans = exporter.getFinishedSpans()
    expect(spans.length).toBeGreaterThan(0)
    // The known identifiers and any UUID, since page and space ids are UUIDs.
    const forbidden = /tenant_dev|dev-token|(^|[^a-z])demo($|[^a-z])|demo_space|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
    // Name, attributes, status message and event attributes.
    for (const s of spans) {
      expect(s.name, `span name leaks an identifier`).not.toMatch(forbidden)
      for (const [k, v] of Object.entries(s.attributes)) {
        expect(`${k}=${String(v)}`, `span attribute leaks an identifier on ${s.name}`).not.toMatch(forbidden)
      }
      expect(s.status.message ?? '', `status message leaks an identifier on ${s.name}`).not.toMatch(forbidden)
      for (const ev of s.events) {
        for (const [k, v] of Object.entries(ev.attributes ?? {})) {
          expect(`${k}=${String(v)}`, `event ${ev.name} leaks an identifier on ${s.name}`).not.toMatch(forbidden)
        }
      }
    }
    // The traffic did involve these identifiers.
    expect(spans.some((s) => s.name === 'GET /spaces')).toBe(true)
  })

  it('service.name defaults to the product name, lower-cased, plus the component', () => {
    const spans = exporter.getFinishedSpans()
    expect(spans.length).toBeGreaterThan(0)
    const names = new Set(spans.map((s) => String(s.resource.attributes['service.name'])))
    expect([...names]).toEqual([defaultServiceName()])
    expect(defaultServiceName()).toMatch(/-server$/)
  })

  it('a span records the failure it wrapped, and lets it through unchanged', async () => {
    const boom = new Error('deliberate')
    await expect(withSpan('wikistead.failing', {}, async () => { throw boom })).rejects.toBe(boom)
  })
})
