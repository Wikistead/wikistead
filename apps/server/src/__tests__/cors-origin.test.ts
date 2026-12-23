// The Host comes from req.headers.host and ignores the trustProxy hostname, so a forged X-Forwarded-Host
// cannot widen CORS.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../app.js'

let app: FastifyInstance

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  await app.close()
  await app.valkey.quit().catch(() => {})
}, 60_000)

describe('CORS allows only the request\'s own origin', () => {
  it('allows the same origin over https', async () => {
    const res = await app.inject({
      method: 'GET', url: '/healthz', headers: { host: 'dev.localhost', origin: 'https://dev.localhost' },
    })
    expect(res.headers['access-control-allow-origin']).toBe('https://dev.localhost')
  })

  it('allows the same origin over http', async () => {
    const res = await app.inject({
      method: 'GET', url: '/healthz', headers: { host: 'dev.localhost', origin: 'http://dev.localhost' },
    })
    expect(res.headers['access-control-allow-origin']).toBe('http://dev.localhost')
  })

  it('refuses a third-party origin instead of reflecting it', async () => {
    const res = await app.inject({
      method: 'GET', url: '/healthz', headers: { host: 'dev.localhost', origin: 'https://evil.example' },
    })
    expect(res.headers['access-control-allow-origin'], 'foreign origin not allowed').toBeUndefined()
  })

  it('refuses another tenant\'s host as the origin', async () => {
    const res = await app.inject({
      method: 'GET', url: '/healthz', headers: { host: 'dev.localhost', origin: 'https://acme.localhost' },
    })
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('sends no allow-origin header when there is no Origin', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz', headers: { host: 'dev.localhost' } })
    expect(res.statusCode).toBe(200)
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('does not widen the allow-set for a forged X-Forwarded-Host', async () => {
    // With trustProxy on, `req.hostname` would prefer this header over the real Host.
    const res = await app.inject({
      method: 'GET', url: '/healthz',
      headers: { host: 'dev.localhost', 'x-forwarded-host': 'evil.example', origin: 'https://evil.example' },
    })
    expect(res.headers['access-control-allow-origin'], 'X-Forwarded-Host is ignored').toBeUndefined()
  })

  it('strips the port from Host before comparing', async () => {
    const res = await app.inject({
      method: 'GET', url: '/healthz', headers: { host: 'dev.localhost:5173', origin: 'https://dev.localhost' },
    })
    expect(res.headers['access-control-allow-origin']).toBe('https://dev.localhost')
  })

  it('does not send Access-Control-Allow-Credentials', async () => {
    const res = await app.inject({
      method: 'GET', url: '/healthz', headers: { host: 'dev.localhost', origin: 'https://dev.localhost' },
    })
    expect(res.headers['access-control-allow-credentials']).toBeUndefined()
  })
})
