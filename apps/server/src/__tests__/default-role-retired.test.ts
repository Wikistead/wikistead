import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

let app: FastifyInstance
let db: TenantDb

// Release the handle in afterAll, because `pool.end()` hangs while a client is checked out.
beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb({ id: 'tenant_dev', slug: 'tenant_dev', plan: 'business', isolation: 'logical' } as Tenant)
}, 120_000)
afterAll(async () => { await db.release(); await app.close(); await admin.end(); await pool.end() }, 120_000)

describe('the default-role surface is gone', () => {
  it('GET /admin/roles/default-role is no longer a route', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/roles/default-role', headers: H })
    expect(res.statusCode).toBe(404)
  }, 60_000)

  it('PUT /admin/roles/default-role is no longer a route', async () => {
    const res = await app.inject({ method: 'PUT', url: '/admin/roles/default-role', headers: H, payload: { defaultRoleId: null } })
    expect(res.statusCode).toBe(404)
  }, 60_000)
})

describe('the replacement toggles', () => {
  it('the every-member toggles read and write', async () => {
    const before = await app.inject({ method: 'GET', url: '/admin/roles/tenant-defaults', headers: H })
    expect(before.statusCode).toBe(200)
    const start = (before.json() as { member: { createSpaces: boolean } }).member.createSpaces
    try {
      const put = await app.inject({
        method: 'PATCH', url: '/admin/roles/tenant-defaults', headers: H,
        payload: { memberCreateSpaces: !start },
      })
      expect(put.statusCode).toBeLessThan(300)
      const after = await app.inject({ method: 'GET', url: '/admin/roles/tenant-defaults', headers: H })
      expect((after.json() as { member: { createSpaces: boolean } }).member.createSpaces).toBe(!start)
    } finally {
      await app.inject({ method: 'PATCH', url: '/admin/roles/tenant-defaults', headers: H, payload: { memberCreateSpaces: start } })
    }
  }, 60_000)
})
