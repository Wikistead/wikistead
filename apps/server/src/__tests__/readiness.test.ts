import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { checkReadiness } from '../readiness.js'
import { buildApp } from '../app.js'

describe('checkReadiness (pure)', () => {
  it('reports ok when every ping succeeds', async () => {
    const r = await checkReadiness({ a: async () => {}, b: async () => {} })
    expect(r).toEqual({ ok: true, deps: { a: true, b: true } })
  })

  it('marks only the failing dependency and reports it to the logger', async () => {
    const failed: string[] = []
    const r = await checkReadiness(
      { good: async () => {}, bad: async () => { throw new Error('down') } },
      (dep) => failed.push(dep),
    )
    expect(r).toEqual({ ok: false, deps: { good: true, bad: false } })
    expect(failed).toEqual(['bad'])
  })

  it('times out a hanging ping as false', async () => {
    const r = await checkReadiness({ hang: () => new Promise(() => {}) }, undefined, 50)
    expect(r).toEqual({ ok: false, deps: { hang: false } })
  })
})

describe('/readyz and /healthz on the real stack', () => {
  let app: FastifyInstance
  beforeAll(async () => {
    app = await buildApp()
    await app.ready()
  })
  afterAll(async () => {
    await app.close()
    await pool.end()
  })

  it('healthz returns a static ok', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz', headers: { host: 'dev.localhost' } })
    expect(res.statusCode).toBe(200)
    // Includes the running version, which needs no dependency.
    expect(res.json()).toEqual({ ok: true, version: expect.stringMatching(/^\d+\.\d+\.\d+/) })
  })

  it('readyz reports every dependency ready without internal details', async () => {
    const res = await app.inject({ method: 'GET', url: '/readyz', headers: { host: 'dev.localhost' } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, deps: { db: true, fga: true, valkey: true, search: true } })
  })
})
