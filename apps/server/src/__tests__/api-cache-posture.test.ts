// Default Cache-Control. Without the header an intermediary may cache heuristically, so routes that
// set nothing get `no-store`, and routes that set their own value keep it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const HOST = 'dev.localhost'
let app: FastifyInstance

const cc = (r: { headers: Record<string, unknown> }): string =>
  String(r.headers['cache-control'] ?? '')

beforeAll(async () => { app = await buildApp(); await app.ready() }, 60_000)
afterAll(async () => { await app.close(); await admin.end(); await pool.end() }, 30_000)

describe('a response says whether it may be stored', () => {
  it('sends no-store from a route that sets nothing', async () => {
    const r = await app.inject({ method: 'GET', url: '/healthz', headers: { host: HOST } })
    expect(r.statusCode).toBe(200)
    expect(cc(r), 'default applied').toBe('no-store')
  })

  it('sends no-store on an error response', async () => {
    const r = await app.inject({ method: 'GET', url: '/spaces', headers: { host: HOST } })
    expect(r.statusCode, 'unauthenticated').toBeGreaterThanOrEqual(400)
    expect(cc(r)).toBe('no-store')
  })

  it('keeps a header the route set itself', async () => {
    const r = await app.inject({ method: 'GET', url: '/pub/robots.txt', headers: { host: HOST } })
    expect(r.statusCode, 'the public shell answered').toBeLessThan(500)
    // public-shell sets `no-store` itself, so use the logo route's `public, max-age=300` to tell
    // the two apart.
    const b = await app.inject({ method: 'GET', url: '/branding/logo', headers: { host: HOST } })
    if (b.statusCode < 400) {
      expect(cc(b), 'the route\'s header is kept').toContain('max-age=300')
    } else {
      // No logo in this tenant. The next test covers this with a registered probe route.
      console.log(`[cache-posture] /branding/logo answered ${b.statusCode} (no logo in this tenant)`)
      expect(cc(r), 'the public shell sets no-store itself').toBe('no-store')
    }
  })

  it('leaves an explicit header on a registered route unchanged', async () => {
    const probe = await buildApp()
    probe.get('/__cache_probe', { config: { public: true } }, async (_req, reply) =>
      reply.header('Cache-Control', 'public, max-age=300').send({ ok: true }))
    await probe.ready()
    try {
      const r = await probe.inject({ method: 'GET', url: '/__cache_probe', headers: { host: HOST } })
      expect(r.statusCode).toBe(200)
      expect(cc(r)).toBe('public, max-age=300')
    } finally {
      await probe.close()
    }
  })

  it('sets the header once rather than appending', async () => {
    const r = await app.inject({ method: 'GET', url: '/healthz', headers: { host: HOST } })
    expect(cc(r).split(',').length).toBe(1)
  })
})
