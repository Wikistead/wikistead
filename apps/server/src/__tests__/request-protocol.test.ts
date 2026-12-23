// `isHttpsRequest` also reads X-Forwarded-Proto from untrusted peers. That is a fail-safe, since it
// only makes that one response stricter (Secure cookie, HSTS). `req.protocol` follows TRUST_PROXY.
import { describe, it, expect, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../app.js'
import { pool } from '../db/pool.js'
import { isHttpsRequest } from '../auth/request-protocol.js'
import { parseTrustProxy } from '../trust-proxy.js'

const apps: FastifyInstance[] = []
async function appTrusting(setting: ReturnType<typeof parseTrustProxy>): Promise<FastifyInstance> {
  const app = await buildApp({ trustProxy: setting })
  app.get('/__probe-proto', async (req) => ({ protocol: req.protocol, isHttps: isHttpsRequest(req) }))
  await app.ready()
  apps.push(app)
  return app
}
afterAll(async () => {
  for (const a of apps) await a.close()
  await pool.end()
})

const get = async (app: FastifyInstance, socket: string, headers: Record<string, string> = {}) => {
  const res = await app.inject({ method: 'GET', url: '/__probe-proto', headers: { host: 'dev.localhost', authorization: 'Bearer dev-token', ...headers }, remoteAddress: socket })
  expect(res.statusCode, res.body).toBe(200)
  return { ...(res.json() as { protocol: string; isHttps: boolean }), hsts: res.headers['strict-transport-security'] }
}

describe('isHttpsRequest and req.protocol', () => {
  it('with no trusted proxy, only isHttpsRequest reads a forged header', async () => {
    const app = await appTrusting(parseTrustProxy(undefined))
    const forged = await get(app, '198.51.100.9', { 'x-forwarded-proto': 'https' })
    expect(forged.protocol, 'Fastify ignores an untrusted peer').toBe('http')
    expect(forged.isHttps, 'the direct read reports https').toBe(true)
    expect(forged.hsts).toMatch(/max-age=/)
  })

  it('a request without https indicators is plain http', async () => {
    const app = await appTrusting(parseTrustProxy(undefined))
    const plain = await get(app, '198.51.100.9')
    expect(plain).toMatchObject({ protocol: 'http', isHttps: false })
    expect(plain.hsts).toBeUndefined()
    expect((await get(app, '198.51.100.9', { 'x-forwarded-proto': 'http' })).isHttps).toBe(false)
  })

  it('a forged header does not affect later requests', async () => {
    const app = await appTrusting(parseTrustProxy(undefined))
    expect((await get(app, '198.51.100.9', { 'x-forwarded-proto': 'https' })).isHttps).toBe(true)
    const next = await get(app, '198.51.100.10')
    expect(next.isHttps).toBe(false)
    expect(next.hsts).toBeUndefined()
  })

  it('with a named proxy, both agree', async () => {
    const app = await appTrusting(['10.0.0.0/8'])
    expect(await get(app, '10.1.2.3', { 'x-forwarded-proto': 'https' })).toMatchObject({ protocol: 'https', isHttps: true })
    expect(await get(app, '10.1.2.3')).toMatchObject({ protocol: 'http', isHttps: false })
  })

  it('accepts https from req.protocol with no forwarded header', () => {
    expect(isHttpsRequest({ headers: {}, protocol: 'https' })).toBe(true)
    expect(isHttpsRequest({ headers: {}, protocol: 'http' })).toBe(false)
    expect(isHttpsRequest({ headers: { 'x-forwarded-proto': 'https, http' }, protocol: 'http' }), 'the first value of a chain is used').toBe(true)
    expect(isHttpsRequest({ headers: { 'x-forwarded-proto': 'http, https' }, protocol: 'http' })).toBe(false)
  })
})
