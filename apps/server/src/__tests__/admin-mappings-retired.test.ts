// Admin is never granted from an IdP group: whoever controls the group would control the tenant.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { isLastAdmin } from '../auth/last-admin.js'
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
  await admin`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub LIKE ${'mapretired-%'}`.catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('the admin-mapping surface is gone', () => {
  for (const [method, url] of [
    ['GET', '/admin/roles/admin-mappings'],
    ['POST', '/admin/roles/admin-mappings'],
    ['DELETE', '/admin/roles/admin-mappings/anything'],
  ] as const) {
    it(`${method} ${url} is not a route any more`, async () => {
      const res = await app.inject({ method, url, headers: H, payload: method === 'POST' ? { groupName: 'X' } : undefined })
      // DELETE matches `/admin/roles/:roleId/...` and is refused there, so it is not asserted as 404.
      expect(res.statusCode, `${method} ${url} is refused`).toBeGreaterThanOrEqual(400)
      expect([200, 201, 204], 'and never succeeds').not.toContain(res.statusCode)
    }, 60_000)
  }
})

describe('isLastAdmin', () => {
  it('is tenant-scoped and refuses an unscoped handle', async () => {
    expect(typeof isLastAdmin).toBe('function')
    await expect(isLastAdmin(admin, 'anyone')).rejects.toThrow(/tenant-scoped/)
  }, 60_000)

  it('answers on a scoped handle', async () => {
    const sub = `mapretired-${STAMP}`
    await admin`INSERT INTO members (tenant_id, sub, email, display_name, role) VALUES (${TENANT}, ${sub}, ${`${sub}@t.test`}, ${sub}, 'admin')`
    // dev-user is also an admin here, so removing this one is not removing the last
    await expect(db.sql`SELECT 1`.then(() => isLastAdmin(db.sql, sub))).resolves.toBe(false)
  }, 60_000)
})
