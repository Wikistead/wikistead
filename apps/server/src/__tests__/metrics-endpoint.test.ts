import { describe, it, expect } from 'vitest'
import { Registry, Counter } from 'prom-client'
import { buildMetricsApp, metricsPort, startMetricsListener } from '../metrics.js'

function freshRegistry(): Registry {
  const r = new Registry()
  new Counter({ name: 'probe_total', help: 'probe', registers: [r] }).inc()
  return r
}

describe('/metrics is bearer-gated with one valid token', () => {
  const TOKEN = 'scrape-secret-test'

  it('no Authorization header → 401', async () => {
    const app = buildMetricsApp({ token: TOKEN, registry: freshRegistry() })
    const res = await app.inject({ method: 'GET', url: '/metrics' })
    expect(res.statusCode).toBe(401)
  })

  it('a non-matching token → 401', async () => {
    const app = buildMetricsApp({ token: TOKEN, registry: freshRegistry() })
    const res = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer scrape-secret-testx' } })
    expect(res.statusCode).toBe(401)
  })

  it('the matching token → 200 in the Prometheus text format', async () => {
    const app = buildMetricsApp({ token: TOKEN, registry: freshRegistry() })
    const res = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: `Bearer ${TOKEN}` } })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/plain')
    expect(res.body).toContain('# HELP probe_total')
    expect(res.body).toContain('probe_total 1')
  })
})

describe('an unset token means the route does not exist', () => {
  it('GET /metrics → 404', async () => {
    for (const token of [undefined, '', '   ']) {
      const app = buildMetricsApp({ token, registry: freshRegistry() })
      const res = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer anything' } })
      expect(res.statusCode, `token=${JSON.stringify(token)}`).toBe(404)
    }
  })

  // The disabled state must be logged, or the 404 gives the operator no clue.
  it('startup names the disabled state and starts no listener', async () => {
    const lines: string[] = []
    const app = await startMetricsListener({ token: '', port: undefined }, (m) => lines.push(m))
    expect(app).toBeNull()
    expect(lines.some((l) => /metrics: disabled/.test(l) && /METRICS_TOKEN/.test(l)), lines.join('\n')).toBe(true)
  })
})

describe('METRICS_PORT', () => {
  it('uses the default when unset or blank, as Docker Compose passes an empty line in .env', () => {
    expect(metricsPort(undefined)).toBe(9464)
    expect(metricsPort('')).toBe(9464)
    expect(metricsPort('9100')).toBe(9100)
  })

  it('refuses a value that is not a port number instead of listening somewhere else', () => {
    expect(() => metricsPort('0')).toThrow(/METRICS_PORT=0/)
    expect(() => metricsPort('http')).toThrow(/METRICS_PORT=http/)
  })
})
