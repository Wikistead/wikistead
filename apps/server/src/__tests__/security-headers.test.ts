// Security headers on every response, set by the server so they hold even if the proxy is misconfigured.
// Tested on the built app via inject.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'

let app: FastifyInstance

beforeAll(async () => {
  app = await buildApp()
  // Two routes with their own policies, registered on the real app so the real onSend hook runs. They are
  // under /public/, since the tenant hook would return 404 for other paths first.
  app.get('/public/__sec_own_csp', async (_req, reply) => {
    reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
    return { ok: true }
  })
  app.get('/public/__sec_own_referrer', async (_req, reply) => {
    reply.header('Referrer-Policy', 'no-referrer')
    return { ok: true }
  })
  await app.ready()
}, 30_000)
afterAll(async () => { await app.close(); await app.valkey.quit().catch(() => {}); await pool.end() }, 30_000)

const get = (headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url: '/healthz', headers })

describe('security headers', () => {
  it('sets nosniff + Referrer-Policy on every response', async () => {
    const r = await get()
    expect(r.headers['x-content-type-options']).toBe('nosniff')
    expect(r.headers['referrer-policy']).toBe('strict-origin-when-cross-origin')
  })

  it('sends HSTS only over HTTPS (X-Forwarded-Proto https)', async () => {
    const https = await get({ 'x-forwarded-proto': 'https' })
    expect(https.headers['strict-transport-security']).toMatch(/max-age=\d+/)
    expect(https.headers['strict-transport-security']).toContain('includeSubDomains')
  })

  it('does not send HSTS over plain HTTP', async () => {
    const http = await get() // inject defaults to http
    expect(http.headers['strict-transport-security']).toBeUndefined()
  })

  it('applies the headers to a 404', async () => {
    const r = await app.inject({ method: 'GET', url: '/no-such-route-xyz' })
    expect(r.statusCode).toBe(404)
    expect(r.headers['x-content-type-options']).toBe('nosniff')
  })

  // The ingress does not add `frame-ancestors 'self'` (no configuration-snippet), so the server does.
  it("adds frame-ancestors 'self' as the CSP of a response that has none", async () => {
    const r = await get()
    expect(r.headers['content-security-policy']).toBe("frame-ancestors 'self'")
  })

  it("keeps a route's own CSP and adds frame-ancestors as a second header", async () => {
    const r = await app.inject({ method: 'GET', url: '/public/__sec_own_csp' })
    expect(r.statusCode, 'route should answer').toBe(200)
    const csp = r.headers['content-security-policy']
    // CSP headers intersect. Merging or replacing could widen or drop the route's policy.
    expect(csp).toEqual(["default-src 'none'; frame-ancestors 'none'", "frame-ancestors 'self'"])
  })

  it("keeps a route's own stricter Referrer-Policy", async () => {
    const r = await app.inject({ method: 'GET', url: '/public/__sec_own_referrer' })
    expect(r.statusCode, 'route should answer').toBe(200)
    expect(r.headers['referrer-policy']).toBe('no-referrer')
  })
})
