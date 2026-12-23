import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { hashPassword } from '../auth/password-hash.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
let app: FastifyInstance
let T: PrivateTenant

const factors = async () => {
  const res = await app.inject({ method: 'GET', url: '/me/factors', headers: T.AUTH })
  expect(res.statusCode, res.body).toBe(200)
  return res.json() as { appliesToMe: boolean; password: { canChange: boolean; minLength: number; maxLength: number } }
}

beforeAll(async () => {
  T = await privateTenant(adminPool, 'tfapplies')
  app = await buildApp(); await app.ready()
}, 180_000)

afterAll(async () => {
  await adminPool`DELETE FROM local_credentials WHERE tenant_id = ${T.id}`.catch(() => {})
  await T.dispose()
  await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('GET /me/factors: whether the second factor and the password card apply', () => {
  it('neither applies to a member with no password (IdP-only)', async () => {
    await adminPool`DELETE FROM local_credentials WHERE tenant_id = ${T.id} AND member_sub = 'dev-user'`
    const body = await factors()
    expect(body.appliesToMe).toBe(false)
    expect(body.password.canChange).toBe(false)
  })

  it('a password on a tenant with local sign-in on: both apply, with the server\'s length rule', async () => {
    await adminPool`
      INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
      VALUES (${T.id}, 'dev-user', ${'dev-user@tfapplies.test'}, ${await hashPassword('correct horse battery')})
      ON CONFLICT (tenant_id, member_sub) DO NOTHING`
    await adminPool`UPDATE tenant_login_prefs SET local_login_enabled = TRUE WHERE tenant_id = ${T.id}`
    const body = await factors()
    expect(body.appliesToMe).toBe(true)
    expect(body.password).toEqual({ canChange: true, minLength: 12, maxLength: 1024 })
  })

  it('the same password with local sign-in turned off for the tenant: neither applies', async () => {
    await adminPool`UPDATE tenant_login_prefs SET local_login_enabled = FALSE WHERE tenant_id = ${T.id}`
    const body = await factors()
    expect(body.appliesToMe).toBe(false)
    expect(body.password.canChange).toBe(false)
    await adminPool`UPDATE tenant_login_prefs SET local_login_enabled = TRUE WHERE tenant_id = ${T.id}`
  })
})
