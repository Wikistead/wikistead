import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../app.js'

let app: FastifyInstance
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }

beforeAll(async () => { app = await buildApp(); await app.ready() }, 120_000)
afterAll(async () => { await app.close(); await app.valkey.quit().catch(() => {}) })

describe('specific 403 codes, one uniform 404', () => {
  it('a cross-origin sign-in is 403 cross_origin_refused, with an unchanged body', async () => {
    const res = await app.inject({
      method: 'POST', url: '/auth/local/login',
      headers: { host: 'dev.localhost', origin: 'https://evil.example', 'content-type': 'application/json' },
      payload: { identifier: 'a@b.test', password: 'x' },
    })
    expect(res.statusCode).toBe(403)
    expect(res.json()).toMatchObject({ status: 403, code: 'cross_origin_refused', detail: 'forbidden', error: 'forbidden' })
  })

  it('an unknown page and an unreadable one answer the same 404 body', async () => {
    const absent = await app.inject({ method: 'GET', url: '/pages/00000000-0000-4000-8000-000000000000', headers: H })
    expect(absent.statusCode).toBe(404)
    expect(absent.json()).toMatchObject({ code: 'not_found', status: 404 })
    // a page id from the other tenant exists but belongs to someone else, so it must look absent
    const foreign = await app.inject({ method: 'GET', url: '/pages/acme_page', headers: H })
    expect(foreign.statusCode).toBe(404)
    expect(foreign.body.replace(/acme_page/g, 'X')).toBe(absent.body.replace(/00000000-0000-4000-8000-000000000000/g, 'X'))
  })
})
