import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { pool, REQUEST_CONNECTIONS, reservedCount, waitForReserved } from '../db/pool.js'
import { metricsRegistry } from '../metrics.js'
import { TenantRegistry } from '../db/registry.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'

// All request connections in use: a request is told so, and readiness notices only when none comes back.
let app: FastifyInstance
let cookie: string
const held: TenantDb[] = []
const holder = { id: 'the-holder', isolation: 'logical' } as Tenant
const holdAll = async () => { while (held.length < REQUEST_CONNECTIONS) held.push(await acquireTenantDb(holder)) }
const giveBack = async (n = held.length) => { for (const db of held.splice(0, n)) await db.release() }
const get = (url: string) => app.inject({ method: 'GET', url, headers: { host: 'dev.localhost', cookie } })
const metric = async (name: string) => ((await metricsRegistry.getSingleMetric(name)!.get()).values[0]!.value)
const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const tenantId = (await new TenantRegistry(pool).findBySlug('dev'))!.id
  cookie = `${SESSION_COOKIE}=${await createSession({ tenantId, sub: 'dev-user', role: 'admin' })}`
}, 60_000)
afterEach(async () => { vi.useRealTimers(); await giveBack() })
afterAll(async () => { await app.close(); await pool.end() })

describe('when every request connection is in use', () => {
  it('answers 503 after a few seconds, and works again as soon as connections are back', async () => {
    await holdAll()
    const before = await metric('db_request_connection_timeouts_total')
    const started = Date.now()
    const answers = await Promise.all(Array.from({ length: 25 }, () => get('/spaces')))
    expect(Date.now() - started).toBeLessThan(9_000)
    for (const res of answers) {
      expect([res.statusCode, res.json().code, res.headers['retry-after']]).toEqual([503, 'server_busy', '5'])
    }
    expect(await metric('db_request_connection_timeouts_total')).toBe(before + 25)
    expect(await metric('db_request_connections_in_use')).toBe(REQUEST_CONNECTIONS)
    expect(await metric('db_request_connections_max')).toBe(REQUEST_CONNECTIONS)

    // The 25 that gave up still stand in the queue. None of them may keep a connection.
    await giveBack()
    await holdAll()
    expect(reservedCount()).toBe(REQUEST_CONNECTIONS)
    await giveBack()
    expect((await get('/spaces')).statusCode).toBe(200)
    expect(await waitForReserved(reservedCount, 2_000)).toBe(0)
  }, 40_000)

  it('stays ready while it is only busy', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await holdAll()
    later(25_000)
    expect((await get('/readyz')).statusCode).toBe(200)
    // One came back and was taken again: requests are being served.
    await giveBack(1)
    await holdAll()
    later(25_000)
    expect((await get('/readyz')).statusCode).toBe(200)
  }, 40_000)

  it('is not ready once none has come back for a while, is never restarted for it, and recovers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await holdAll()
    later(31_000)
    const res = await get('/readyz')
    expect([res.statusCode, res.json().deps.requests, res.json().deps.db]).toEqual([503, false, true])
    expect((await get('/healthz')).statusCode).toBe(200)
    await giveBack(1)
    expect((await get('/readyz')).statusCode).toBe(200)
  }, 40_000)
})
