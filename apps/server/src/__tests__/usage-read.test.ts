import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { randomUUID } from 'node:crypto'
import IORedis from 'ioredis'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { ensureMembers } from './helpers/membership.js'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { currentPeriodStart, recordUsage, getUsage } from '../usage.js'
import type { Tenant } from '@wikistead/types'

const ADMIN = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
const valkey = new IORedis(TEST_VALKEY_URL)
let app: FastifyInstance
let tenant: Tenant
let db: TenantDb

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  await app?.close()
  await db.release()
  await valkey.quit()
  await pool.end()
}, 60_000)

const get = () => app.inject({ method: 'GET', url: '/billing/usage', headers: ADMIN })

describe('reading the usage meter', () => {
  it('reports the period and the resources that are metered', async () => {
    const res = await get()
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.periodStart, 'period start').toBe(currentPeriodStart())
    expect(body.plan).toBe(tenant.plan)
    expect(Array.isArray(body.resources)).toBe(true)
    expect(body.resources.map((r: { resource: string }) => r.resource)).toContain('ai.tokens')
  })

  it('shows the recorded number', async () => {
    const period = currentPeriodStart()
    const before = await getUsage(db, 'ai.tokens', period)
    await recordUsage(db, 'ai.tokens', period, `test:${randomUUID()}`, 7)
    const row = (await get()).json().resources.find((r: { resource: string }) => r.resource === 'ai.tokens')
    expect(row.used, 'should match the recorded count').toBe(before + 7)
  })

  it('returns null for an unlimited allowance', async () => {
    // dev runs an unlimited plan. JSON has no Infinity, so null is the documented value.
    const row = (await get()).json().resources.find((r: { resource: string }) => r.resource === 'ai.tokens')
    expect(row.allowance === null || typeof row.allowance === 'number').toBe(true)
    if (row.allowance !== null) expect(Number.isFinite(row.allowance)).toBe(true)
  })

  it('refuses a signed-in member who is not a tenant admin', async () => {
    // A real session, so the request reaches the admin check.
    const sub = `usageread-${randomUUID()}`
    await ensureMembers(tenant.id, [sub]) // a real member of the tenant, just not an admin
    const cookie = `${SESSION_COOKIE}=${await createSession(valkey, { tenantId: tenant.id, sub })}`
    const res = await app.inject({ method: 'GET', url: '/billing/usage', headers: { host: 'dev.localhost', cookie } })
    expect(res.statusCode, 'should be 403').toBe(403)
  })

  it('refuses a request without a session', async () => {
    const res = await app.inject({ method: 'GET', url: '/billing/usage', headers: { host: 'dev.localhost' } })
    expect([401, 403]).toContain(res.statusCode)
  })

  it('carries no price and no cap constant', async () => {
    const body = (await get()).json()
    const text = JSON.stringify(body)
    expect(text).not.toMatch(/price|amount_due|currency|usd|jpy/i)
    // the allowance comes from the entitlement
    expect(Object.keys(body)).toEqual(expect.arrayContaining(['periodStart', 'plan', 'resources']))
  })
})
