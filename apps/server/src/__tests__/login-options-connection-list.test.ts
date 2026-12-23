import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { fgaClient } from '@wikistead/authz'
import { provisionTenant } from '../auth/provisioning.js'
import { encryptSecret } from '../auth/secret-crypto.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SLUG = `loginopts-${STAMP}`
const HOST = `${SLUG}.localhost`

let app: FastifyInstance
let tenantId = ''
// sort 0 gets the larger id, so ordering by id instead of `sort` would be caught.
const [idSmall, idLarge] = [randomUUID(), randomUUID()].sort() as [string, string]
const connA = idLarge  // sort 0
const connB = idSmall  // sort 1
const connBroken = randomUUID()

const insert = async (id: string, sort: number, secretEnc: string | null) => {
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort)
    VALUES (${id}, ${tenantId}, 'https://idp.example', 'c', ${secretEnc}, 'openid', ${`http://${HOST}/auth/callback`}, true, ${sort})`
}
const options = async () => {
  const res = await app.inject({ method: 'GET', url: '/auth/login-options', headers: { host: HOST } })
  expect(res.statusCode).toBe(200)
  return res.json() as { social?: string[]; methods: string[]; connections: { id: string; kind: string; label: string | null; brand: string | null }[] }
}

beforeAll(async () => {
  const t = await provisionTenant(fgaClient, { slug: SLUG, admin: { sub: `loginopts-admin-${STAMP}` } })
  tenantId = t.tenantId
  await insert(connA, 0, null)
  await insert(connB, 1, encryptSecret('a-real-secret'))
  await insert(connBroken, 2, 'not-a-valid-ciphertext')
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  await app.close()
  await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
  await admin.end()
  await pool.end()
}, 60_000)

describe('the login-options connection list', () => {
  it('lists connections in order with opaque ids, dropping the undecryptable one', async () => {
    const o = await options()
    expect(o.connections.map((c) => c.id)).toEqual([connA, connB])
    expect(o.connections.every((c) => c.kind === 'oidc' && c.label === null && c.brand === null)).toBe(true)
    // Exact keys: internal attributes such as trustGroups must not reach this unauthenticated route.
    for (const c of o.connections) expect(Object.keys(c).sort()).toEqual(['brand', 'id', 'kind', 'label'])
    expect(o.connections.some((c) => c.id === tenantId), 'ids are not the tenant id').toBe(false)
    expect(o.methods).toEqual(['oidc'])
    expect(o.social, 'no social field').toBeUndefined()
  }, 60_000)

  it('the platform connection is listed beside the tenant IdP unless disabled', async () => {
    process.env.PLATFORM_OIDC_ISSUER = 'https://platform.example'
    process.env.PLATFORM_OIDC_CLIENT_ID = 'pc'
    process.env.PLATFORM_OIDC_REDIRECT_URI = `http://${HOST}/auth/callback`
    try {
      const o = await options()
      expect(o.connections[o.connections.length - 1], 'platform last').toMatchObject({ id: 'platform', kind: 'platform' })
      expect(o.connections.some((c) => c.kind === 'oidc'), 'the tenant IdP is listed too').toBe(true)

      await admin`INSERT INTO tenant_login_prefs (tenant_id, platform_login_disabled) VALUES (${tenantId}, true)
        ON CONFLICT (tenant_id) DO UPDATE SET platform_login_disabled = true`
      try {
        const enforced = await options()
        expect(enforced.connections.some((c) => c.kind === 'platform'), 'platform connection removed').toBe(false)
        expect(enforced.methods.includes('platform-oidc'), 'method removed').toBe(false)
      } finally {
        await admin`DELETE FROM tenant_login_prefs WHERE tenant_id = ${tenantId}`
      }
    } finally {
      for (const k of ['PLATFORM_OIDC_ISSUER', 'PLATFORM_OIDC_CLIENT_ID', 'PLATFORM_OIDC_REDIRECT_URI']) delete process.env[k]
    }
  }, 60_000)
})
