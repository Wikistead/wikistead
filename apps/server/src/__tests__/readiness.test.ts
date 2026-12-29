import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { SearchUnavailableError, type SearchDriver } from '@wikistead/hooks'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { checkReadiness } from '../readiness.js'
import { buildApp } from '../app.js'

describe('checkReadiness (pure)', () => {
  it('reports ok when every ping succeeds', async () => {
    const r = await checkReadiness({ a: async () => {}, b: async () => {} })
    expect(r).toEqual({ ok: true, deps: { a: true, b: true } })
  })

  it('marks only the failing dependency and tells the reporter about each', async () => {
    const failed: string[] = []
    const passed: string[] = []
    const r = await checkReadiness(
      { good: async () => {}, bad: async () => { throw new Error('down') } },
      { failed: (dep) => { failed.push(dep) }, succeeded: (dep) => { passed.push(dep) } },
    )
    expect(r).toEqual({ ok: false, deps: { good: true, bad: false } })
    expect(failed).toEqual(['bad'])
    expect(passed).toEqual(['good'])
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
    expect(res.json()).toEqual({ ok: true, deps: { db: true, requests: true, fga: true, valkey: true, search: true } })
  })

  it('search down leaves readyz at 200 and shows in deps', async () => {
    const check = vi.spyOn(app.searchDriver as Required<SearchDriver>, 'checkIndex').mockRejectedValue(new SearchUnavailableError())
    const ensure = vi.spyOn(app.searchDriver, 'ensureIndex')
    try {
      await app.searchHealth.check()
      const res = await app.inject({ method: 'GET', url: '/readyz', headers: { host: 'dev.localhost' } })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ ok: true, deps: { db: true, requests: true, fga: true, valkey: true, search: false } })
      expect(ensure, 'a probe must not write to the search engine').not.toHaveBeenCalled()
    } finally {
      check.mockRestore()
      ensure.mockRestore()
      await app.searchHealth.check()
    }
  })

  it.each(['db', 'fga', 'valkey'])('%s down answers 503 and names nothing but the dependency', async (dep) => {
    const real = app.readinessPings[dep]!
    app.readinessPings[dep] = async () => { throw new Error('connect ECONNREFUSED 10.0.0.9:5432') }
    try {
      const res = await app.inject({ method: 'GET', url: '/readyz', headers: { host: 'dev.localhost' } })
      expect(res.statusCode).toBe(503)
      expect(res.json()).toEqual({ ok: false, deps: { db: true, requests: true, fga: true, valkey: true, search: true, [dep]: false } })
    } finally {
      app.readinessPings[dep] = real
    }
  })
})
