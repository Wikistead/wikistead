import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../app.js'
import { problem, problemFromLegacy, tooManyRequests, problemBody, codeFromLegacyError, defaultProblemCode } from '../problem.js'

describe('problem helpers', () => {
  let f: FastifyInstance
  beforeAll(async () => {
    f = Fastify()
    f.get('/p', async (_req, reply) => problem(reply, 409, 'seat_floor', 'This workspace cannot go below 3 seats.', { remainingKind: 'seats', code: 'ignored', status: 1 }))
    f.get('/legacy', async (_req, reply) => problemFromLegacy(reply, 404, 'page not found'))
    f.get('/legacy-code', async (_req, reply) => problemFromLegacy(reply, 401, 'session_ended'))
    f.get('/429', async (_req, reply) => tooManyRequests(reply, { code: 'search_rate', retryAfterS: 12.2, detail: 'slow down' }))
    f.get('/429-default', async (_req, reply) => tooManyRequests(reply, { retryAfterS: 0 }))
    await f.ready()
  })
  afterAll(async () => { await f.close() })

  it('sends problem+json with standard members, a code and the legacy error text', async () => {
    const r = await f.inject('/p')
    expect(r.statusCode).toBe(409)
    expect(r.headers['content-type']).toMatch(/^application\/problem\+json/)
    expect(r.json()).toEqual({
      type: 'https://docs.wikistead.com/reference/errors/#seat_floor',
      title: 'Seat floor',
      status: 409,
      detail: 'This workspace cannot go below 3 seats.',
      code: 'seat_floor',
      error: 'This workspace cannot go below 3 seats.',
      remainingKind: 'seats',
    })
  })

  it('gives a code-less site the status default and uses a code-shaped error as the code', async () => {
    expect((await f.inject('/legacy')).json()).toMatchObject({ code: 'not_found', status: 404, error: 'page not found', detail: 'page not found' })
    expect((await f.inject('/legacy-code')).json()).toMatchObject({ code: 'session_ended', error: 'session_ended' })
    expect(codeFromLegacyError('a sentence', 403)).toBe('forbidden')
    expect(defaultProblemCode(599)).toBe('internal_error')
  })

  it('problemBody never lets an extension shadow a standard member', () => {
    expect(problemBody(400, 'x', 'd', { title: 'evil', status: 200, error: 'e', other: 1 })).toMatchObject({ title: 'X', status: 400, error: 'd', other: 1 })
  })

  it('tooManyRequests sends whole-second Retry-After, one body, no RateLimit headers', async () => {
    const r = await f.inject('/429')
    expect(r.statusCode).toBe(429)
    expect(r.headers['retry-after']).toBe('13')
    expect(r.headers['content-type']).toMatch(/^application\/problem\+json/)
    expect(r.json()).toMatchObject({ code: 'search_rate', status: 429, detail: 'slow down', error: 'slow down' })
    for (const h of Object.keys(r.headers)) expect(h).not.toMatch(/^(x-)?ratelimit/i)
    const d = await f.inject('/429-default')
    expect(d.headers['retry-after']).toBe('1')
    expect(d.json()).toMatchObject({ code: 'rate_limited', status: 429 })
  })
})

describe('framework errors answer in the problem shape', () => {
  let app: FastifyInstance
  beforeAll(async () => {
    app = await buildApp()
    app.get('/__probe-throw-problem', async () => { throw Object.assign(new Error('boom'), { statusCode: 418 }) })
    app.post('/__probe-validate-problem', { schema: { body: { type: 'object', required: ['n'], properties: { n: { type: 'number' } } } } }, async () => ({ ok: true }))
    await app.ready()
  }, 60_000)
  afterAll(async () => { await app.close() })
  const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }

  it('an unknown route is a 404 problem with code not_found', async () => {
    const r = await app.inject({ method: 'GET', url: '/no-such-route-problem', headers: H })
    expect(r.statusCode).toBe(404)
    expect(r.headers['content-type']).toMatch(/^application\/problem\+json/)
    expect(r.json()).toMatchObject({ status: 404, code: 'not_found', title: 'Not found', type: expect.stringContaining('#not_found') })
  })

  it('a thrown error keeps its status and message and gains the problem members', async () => {
    const r = await app.inject({ method: 'GET', url: '/__probe-throw-problem', headers: H })
    expect(r.statusCode).toBe(418)
    expect(r.headers['content-type']).toMatch(/^application\/problem\+json/)
    expect(r.json()).toMatchObject({ status: 418, detail: 'boom', error: 'boom', message: 'boom', code: 'bad_request' })
  })

  it('a validation failure is a 400 problem', async () => {
    const r = await app.inject({ method: 'POST', url: '/__probe-validate-problem', headers: { ...H, 'content-type': 'application/json' }, payload: { n: 'x' } })
    expect(r.statusCode).toBe(400)
    expect(r.headers['content-type']).toMatch(/^application\/problem\+json/)
    expect(r.json()).toMatchObject({ status: 400, title: expect.any(String), detail: expect.stringContaining('body/n') })
    expect(typeof r.json().code).toBe('string')
  })
})
