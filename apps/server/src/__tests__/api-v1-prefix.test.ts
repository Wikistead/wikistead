// A key on an unversioned path is refused before lookup, so the response says nothing about the key.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { deleteTuples, fgaClient } from '@wikistead/authz'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { createApiKey } from '../routes/api-keys.js'
import { buildApp } from '../app.js'
import { rewriteApiVersion } from '../api-version.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const OWNER = 'api-v1-prefix'

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
let key: string
let sid: string

const withKey = (url: string, token = key, host = 'dev.localhost') =>
  app.inject({ method: 'GET', url, headers: { host, authorization: `Bearer ${token}` } })

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  await ensureMembers(tenant.id, [OWNER])
  key = (await createApiKey(db, { tenantId: tenant.id, plan: 'pro', ownerUserId: OWNER, name: 'v1-prefix-key' })).plaintext
  sid = await createSession(valkey, { tenantId: tenant.id, sub: OWNER, role: 'member' })
}, 180_000)

afterAll(async () => {
  await admin`DELETE FROM api_keys WHERE tenant_id = ${tenant.id} AND owner_user_id = ${OWNER}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${tenant.id} AND sub = ${OWNER}`.catch(() => {})
  await deleteTuples(fgaClient, memberTuples(tenant.id, [OWNER])).catch(() => {})
  await db.release()
  await app.close(); await valkey.quit(); await admin.end(); await pool.end()
}, 120_000)

describe('rewriteApiVersion', () => {
  const fake = (url: string) => ({ url }) as never
  it('strips only a whole /v1 segment', () => {
    expect(rewriteApiVersion(fake('/v1/pages?x=1'))).toBe('/pages?x=1')
    expect(rewriteApiVersion(fake('/v1'))).toBe('/')
    expect(rewriteApiVersion(fake('/v1?x=1'))).toBe('/?x=1')
    expect(rewriteApiVersion(fake('/v10/pages'))).toBe('/v10/pages')
    expect(rewriteApiVersion(fake('/pages/v1'))).toBe('/pages/v1')
  })
})

describe('API keys work only under /api/v1', () => {
  it('refuses a key on an unversioned path with 401 api_version_required', async () => {
    const res = await withKey('/api-keys/mine')
    expect(res.statusCode, res.body).toBe(401)
    expect(res.headers['content-type']).toContain('application/problem+json')
    const body = res.json<{ code: string; versionedPath: string; detail: string }>()
    expect(body.code).toBe('api_version_required')
    expect(body.versionedPath).toBe('/api/v1/api-keys/mine')
    expect(body.detail).toContain('/api/v1')
  })

  it('refuses before looking the key up', async () => {
    const res = await withKey('/api-keys/mine', 'wks_AAAAAAAA_notarealsecretnotarealsecretxx')
    expect(res.statusCode).toBe(401)
    expect(res.json<{ code: string }>().code).toBe('api_version_required')
  })

  it('serves the same key on /v1', async () => {
    const res = await withKey('/v1/api-keys/mine')
    expect(res.statusCode, res.body).toBe(200)
  })

  it('keeps the query string through the rewrite', async () => {
    const res = await withKey('/v1/api-keys/mine?probe=1')
    expect(res.statusCode, res.body).toBe(200)
  })

  it('answers an unknown /v1 route as 404, not as a version error', async () => {
    const res = await withKey('/v1/no-such-route')
    expect(res.statusCode).toBe(404)
  })
})

describe('a session works on both spellings', () => {
  for (const url of ['/api-keys/mine', '/v1/api-keys/mine']) {
    it(`GET ${url} with a session cookie`, async () => {
      const res = await app.inject({ method: 'GET', url, headers: { host: 'dev.localhost', cookie: `${SESSION_COOKIE}=${sid}` } })
      expect(res.statusCode, res.body).toBe(200)
    })
  }
})

describe('tenant isolation holds on /v1', () => {
  it("refuses tenant dev's key on another tenant's host", async () => {
    const res = await withKey('/v1/api-keys/mine', key, 'acme.localhost')
    expect(res.statusCode, res.body).toBe(401)
    expect(res.json<{ code: string }>().code).not.toBe('api_version_required')
  })

  it("refuses tenant dev's session cookie on another tenant's host", async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/api-keys/mine', headers: { host: 'acme.localhost', cookie: `${SESSION_COOKIE}=${sid}` } })
    expect(res.statusCode, res.body).toBe(401)
  })
})
