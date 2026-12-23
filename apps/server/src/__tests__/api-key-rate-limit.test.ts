import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import postgres from 'postgres'
import IORedis from 'ioredis'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { createApiKey } from '../routes/api-keys.js'
import { UNLIMITED, registerEntitlementsResolver, resetEntitlementsResolver, type Entitlements } from '@wikistead/entitlements'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const TENANT = 'tenant_dev'
const HOST = 'dev.localhost'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
let db: TenantDb, app: FastifyInstance
const bearer = (tok: string) => ({ host: HOST, authorization: `Bearer ${tok}` })
const limits = (perKey: number, perTenant: number): Entitlements => ({ ...UNLIMITED, apiRateLimit: { perKey, perTenant } })
const get = (tok: string) => app.inject({ method: 'GET', url: '/v1/api-keys', headers: bearer(tok) })

beforeAll(async () => { db = await acquireTenantDb(asTenant(TENANT)); app = await buildApp(); await app.ready() }, 30_000)
afterAll(async () => {
  resetEntitlementsResolver()
  await app.close()
  await admin`DELETE FROM api_keys WHERE tenant_id = ${TENANT}`.catch(() => {})
  await db.release(); await admin.end(); await valkey.quit(); await pool.end()
}, 30_000)
beforeEach(() => resetEntitlementsResolver())

async function freshKey(): Promise<{ id: string; plaintext: string }> {
  const k = await createApiKey(db, { tenantId: TENANT, plan: 'pro', ownerUserId: 'dev-user', name: 'rl', scope: 'read' })
  await valkey.del(`apikey-rl:key:${k.id}`)
  return k
}

describe('API key request rate limiting', () => {
  it('returns 429 with Retry-After once a key reaches its cap', async () => {
    const k = await freshKey()
    await valkey.del(`apikey-rl:tenant:${TENANT}`)
    registerEntitlementsResolver(() => limits(2, 1000)) // per-key 2 with a high tenant limit, so per-key trips
    expect((await get(k.plaintext)).statusCode).toBe(200) // 1
    expect((await get(k.plaintext)).statusCode).toBe(200) // 2
    const third = await get(k.plaintext)
    expect(third.statusCode).toBe(429)                    // 3 → over per-key cap
    expect(third.headers['retry-after']).toBeTruthy()
  })

  it('limits the tenant across multiple keys', async () => {
    const a = await freshKey(); const b = await freshKey()
    await valkey.del(`apikey-rl:tenant:${TENANT}`)
    registerEntitlementsResolver(() => limits(1000, 2)) // a high per-key limit and tenant 2, so the combined limit trips
    expect((await get(a.plaintext)).statusCode).toBe(200) // tenant 1 (key a)
    expect((await get(b.plaintext)).statusCode).toBe(200) // tenant 2 (key b)
    expect((await get(a.plaintext)).statusCode).toBe(429) // tenant 3 → over per-tenant cap
  })

  it('skips the limiter on self-hosted unlimited plans', async () => {
    const k = await freshKey()
    await valkey.del(`apikey-rl:tenant:${TENANT}`)
    // the default resolver is unlimited
    for (let i = 0; i < 8; i++) expect((await get(k.plaintext)).statusCode).toBe(200)
  })
})

// apiAccess is checked on every request so a downgrade stops already-issued keys.
describe('API key apiAccess request-path gate', () => {
  it('lets a valid key through when apiAccess is on', async () => {
    const k = await freshKey()
    await valkey.del(`apikey-rl:tenant:${TENANT}`)
    expect((await get(k.plaintext)).statusCode).toBe(200)
  })

  it('rejects an existing key with 403 after a downgrade and keeps the key', async () => {
    const k = await freshKey()
    await valkey.del(`apikey-rl:tenant:${TENANT}`)
    registerEntitlementsResolver(() => ({ ...UNLIMITED, apiAccess: false }))
    const res = await get(k.plaintext)
    expect(res.statusCode).toBe(403)                         // gated before the rate limit
    expect((res.json() as { error: string }).error).toMatch(/not available/i)
    const rows = await admin`SELECT 1 FROM api_keys WHERE id = ${k.id}` // non-destructive
    expect(rows.length).toBe(1)                              // key survives downgrade → re-upgrade restores
  })

  it('distinguishes the apiAccess 403 from the read-only scope 403', async () => {
    const k = await freshKey() // scope: 'read'
    await valkey.del(`apikey-rl:tenant:${TENANT}`)
    // apiAccess off on a GET: the apiAccess 403
    registerEntitlementsResolver(() => ({ ...UNLIMITED, apiAccess: false }))
    const denied = await get(k.plaintext)
    expect(denied.statusCode).toBe(403)
    expect((denied.json() as { error: string }).error).toMatch(/not available/i)
    // a read key on a write: the read-only 403
    resetEntitlementsResolver()
    const write = await app.inject({
      method: 'POST', url: '/v1/api-keys',
      headers: { ...bearer(k.plaintext), 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'x', scope: 'read' }),
    })
    expect(write.statusCode).toBe(403)
    expect((write.json() as { error: string }).error).toMatch(/read-only/i)
  })
})
