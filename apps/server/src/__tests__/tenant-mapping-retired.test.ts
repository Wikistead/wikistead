// The tenant group-mapping routes are retired and answer 410. Equivalent behaviour on the surviving paths is covered by space-mapping-retired,
// group-grant, group-grant-entitlement, custom-roles-tenant and group-name-unconfirmed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

let app: FastifyInstance
let db: TenantDb

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
}, 120_000)

afterAll(async () => {
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('mapping routes return 410', () => {
  // 410 tells scripts the route was withdrawn, unlike 404, and the body says what to use instead.
  it('create', async () => {
    const res = await app.inject({
      method: 'POST', url: '/admin/roles/mappings', headers: H,
      payload: { groupName: `tmr-${STAMP}`, roleId: 'whatever', resourceType: 'tenant', resourceId: TENANT },
    })
    expect(res.statusCode).toBe(410)
    expect(res.json()).toMatchObject({ code: 'mapping_retired' })
    expect(JSON.stringify(res.json()), 'names the replacement rather than just refusing').toMatch(/tenant settings|Members tab/i)
  }, 60_000)

  it('list', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/roles/mappings', headers: H })
    expect(res.statusCode).toBe(410)
  }, 60_000)

  it('delete', async () => {
    // No content-type on a bodyless DELETE: Fastify would answer 400 FST_ERR_CTP_EMPTY_JSON_BODY.
    const res = await app.inject({ method: 'DELETE', url: `/admin/roles/mappings/${STAMP}`, headers: { host: H.host, authorization: H.authorization } })
    expect(res.statusCode).toBe(410)
  }, 60_000)

  it('no longer creates mapping rows', async () => {
    const [{ n }] = await admin<[{ n: string }]>`SELECT count(*)::text AS n FROM group_role_mappings WHERE tenant_id = ${TENANT} AND group_name LIKE ${'tmr-%'}`
    expect(n).toBe('0')
  }, 60_000)
})
