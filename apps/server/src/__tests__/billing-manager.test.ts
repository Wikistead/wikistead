import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { fgaClient, isBillingManager } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import { readableAdminSurfaces } from '../routes/admin-surfaces.js'
import { billingRegistered } from '../billing-sink.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const TENANT = 'tenant_dev'
const OTHER_TENANT = 'tenant_acme' // a real seeded neighbour tenant
const STAMP = Date.now().toString(36)
const BILLER = `billing-manager-holder-${STAMP}`
const PLAIN = `billing-manager-plain-${STAMP}`
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }
const session = async (sub: string) => ({
  host: 'dev.localhost',
  cookie: `${SESSION_COOKIE}=${await createSession(valkey, { tenantId: TENANT, sub, role: 'member' })}`,
})

let app: FastifyInstance
let roleId = ''

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const res = await app.inject({
    method: 'POST', url: '/admin/roles', headers: H,
    payload: { name: `billing-manager-${STAMP}`, capabilities: ['manageBilling'], scope: 'tenant' },
  })
  expect(res.statusCode, res.body).toBe(201)
  roleId = (res.json() as { id: string }).id
  await seatMembers(admin, TENANT, [BILLER, PLAIN])
  const assign = await app.inject({
    method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: H,
    payload: { resourceType: 'tenant', resourceId: TENANT, principal: `user:${BILLER}` },
  })
  expect(assign.statusCode, assign.body).toBe(201)
  await ensureMembers(TENANT, [BILLER, PLAIN])
}, 180_000)

afterAll(async () => {
  const { deleteTuples } = await import('@wikistead/authz')
  await deleteTuples(fgaClient, memberTuples(TENANT, [BILLER, PLAIN])).catch(() => {})
  await admin`DELETE FROM role_assignments WHERE principal = ${`user:${BILLER}`}`.catch(() => {})
  if (roleId) await admin`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
  await unseatMembers(admin, TENANT, [BILLER, PLAIN])
  await app.close(); await admin.end(); await valkey.quit(); await pool.end()
}, 120_000)

describe('a billing manager runs billing and nothing else', () => {
  it('can open billing (usage while billing is unregistered) but no settings', async () => {
    const open = await readableAdminSurfaces(fgaClient, BILLER, TENANT)
    expect(open).toEqual([billingRegistered() ? 'billing' : 'usage'])
  }, 120_000)

  it('reads usage (200) through the same route an admin uses', async () => {
    const res = await app.inject({ method: 'GET', url: '/billing/usage', headers: await session(BILLER) })
    expect(res.statusCode, res.body).toBe(200)
  }, 120_000)

  it('is refused every other admin setting', async () => {
    const h = await session(BILLER)
    expect((await app.inject({ method: 'GET', url: '/admin/roles', headers: h })).statusCode).toBe(403)
    expect((await app.inject({ method: 'GET', url: '/members', headers: h })).statusCode).toBe(403)
    expect((await app.inject({ method: 'GET', url: '/admin/login-methods', headers: h })).statusCode).toBe(403)
  }, 120_000)

  it('a member without the capability gets the standard 403', async () => {
    const res = await app.inject({ method: 'GET', url: '/billing/usage', headers: await session(PLAIN) })
    expect(res.statusCode).toBe(403)
    expect(await isBillingManager(fgaClient, PLAIN, TENANT)).toBe(false)
  }, 120_000)

  it('the grant does not cross tenants', async () => {
    expect(await isBillingManager(fgaClient, BILLER, TENANT)).toBe(true)
    expect(await isBillingManager(fgaClient, BILLER, OTHER_TENANT)).toBe(false)
  }, 120_000)

  it('an admin has billing implicitly', async () => {
    expect(await isBillingManager(fgaClient, 'dev-user', TENANT)).toBe(true)
    expect((await app.inject({ method: 'GET', url: '/billing/usage', headers: H })).statusCode).toBe(200)
  }, 120_000)
})
