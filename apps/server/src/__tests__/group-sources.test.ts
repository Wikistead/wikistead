import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
let app: FastifyInstance
let pt: PrivateTenant
let other: PrivateTenant

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  pt = await privateTenant(admin, 'tgroupsrca')
  other = await privateTenant(admin, 'tgroupsrcb')
}, 60_000)
afterEach(async () => {
  await admin`DELETE FROM tenant_oidc WHERE tenant_id = ANY(${[pt.id, other.id]})`
  await admin`DELETE FROM tenant_saml WHERE tenant_id = ANY(${[pt.id, other.id]})`
  await admin`DELETE FROM scim_tokens WHERE tenant_id = ANY(${[pt.id, other.id]})`
  await admin`UPDATE members SET groups = '{}' WHERE tenant_id = ANY(${[pt.id, other.id]})`
})
afterAll(async () => {
  await pt.dispose()
  await other.dispose()
  await app.close()
  await admin.end()
  await pool.end()
}, 60_000)

const ask = async (t: PrivateTenant) => (await app.inject({ method: 'GET', url: '/members/group-sources', headers: t.AUTH })).json() as { available: boolean }
// the tenant registry caches only the resolved tenant, so a write to these rows shows on the next request

describe('GET /members/group-sources', () => {
  it('a workspace with no group source reports false', async () => {
    expect(await ask(pt)).toEqual({ available: false })
  })
  it('an OIDC connection that trusts groups reports true and one that does not reports false', async () => {
    await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, redirect_uri, enabled, sort, trust_groups)
      VALUES (${randomUUID()}, ${pt.id}, 'https://idp.example', 'c', 'https://app.example/cb', true, 0, false)`
    expect(await ask(pt)).toEqual({ available: false })
    await admin`UPDATE tenant_oidc SET trust_groups = true WHERE tenant_id = ${pt.id}`
    expect(await ask(pt)).toEqual({ available: true })
    await admin`UPDATE tenant_oidc SET enabled = false WHERE tenant_id = ${pt.id}`
    expect(await ask(pt)).toEqual({ available: false })
  })
  it('a live SCIM token reports true and a revoked one does not', async () => {
    const [row] = await admin<{ id: string }[]>`INSERT INTO scim_tokens (tenant_id, name, token_prefix, token_hash)
      VALUES (${pt.id}, 't', 'wsc_grp', 'hash') RETURNING id`
    expect(await ask(pt)).toEqual({ available: true })
    await admin`UPDATE scim_tokens SET revoked_at = now() WHERE id = ${row!.id}`
    expect(await ask(pt)).toEqual({ available: false })
  })
  it('members who already carry group names report true', async () => {
    await admin`UPDATE members SET groups = ARRAY['eng'] WHERE tenant_id = ${pt.id} AND sub = 'dev-user'`
    expect(await ask(pt)).toEqual({ available: true })
  })
  it("another workspace's source does not show here (tenant isolation)", async () => {
    await admin`INSERT INTO scim_tokens (tenant_id, name, token_prefix, token_hash) VALUES (${other.id}, 't', 'wsc_grpb', 'hash')`
    expect(await ask(other)).toEqual({ available: true })
    expect(await ask(pt)).toEqual({ available: false })
  })
  it('it is not open to anonymous callers', async () => {
    const r = await app.inject({ method: 'GET', url: '/members/group-sources', headers: { host: pt.H.host } })
    expect(r.statusCode).toBe(401)
  })
})
