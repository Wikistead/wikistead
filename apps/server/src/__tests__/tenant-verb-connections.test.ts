// A tenant role can carry `manageConnections`, so sign-in methods can be delegated without granting
// admin. Tested against a real store: an admin passes, a member with the role passes, a plain member
// does not.
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, isConnectionManager, isRoleManager, isAuditReader } from '@wikistead/authz'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const HOLDER = `verbconn-holder-${STAMP}`
const PLAIN = `verbconn-plain-${STAMP}`
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

let app: FastifyInstance
let db: TenantDb
let roleId = ''

beforeAll(async () => {
  // The role holder must be a member, so the fixture adds one.
  await seatMembers(admin, TENANT, [HOLDER])
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  const res = await app.inject({
    method: 'POST', url: '/admin/roles', headers: H,
    payload: { name: `verbconn-${STAMP}`, capabilities: ['manageConnections'], scope: 'tenant' },
  })
  expect(res.statusCode, res.body).toBe(201)
  roleId = (res.json() as { id: string }).id
  const assign = await app.inject({
    method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: H,
    payload: { resourceType: 'tenant', resourceId: TENANT, principal: `user:${HOLDER}` },
  })
  expect(assign.statusCode, assign.body).toBe(201)
}, 180_000)

afterAll(async () => {
  await unseatMembers(admin, TENANT, [HOLDER])
  await admin`DELETE FROM role_assignments WHERE principal = ${`user:${HOLDER}`}`.catch(() => {})
  await admin`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('manageConnections', () => {
  it('lets a member with the role manage connections', async () => {
    expect(await isConnectionManager(fgaClient, HOLDER, TENANT), 'the role confers the verb').toBe(true)
    const { isTenantAdmin } = await import('@wikistead/authz')
    expect(await isTenantAdmin(fgaClient, HOLDER, TENANT), 'and it did not make them an admin').toBe(false)
  }, 120_000)

  it('refuses a plain member', async () => {
    expect(await isConnectionManager(fgaClient, PLAIN, TENANT)).toBe(false)
  }, 120_000)

  it('still allows admins (`or admin`)', async () => {
    expect(await isConnectionManager(fgaClient, 'dev-user', TENANT)).toBe(true)
  }, 120_000)

  it('does not grant the other tenant verbs', async () => {
    // Each verb is separate, so holding one does not grant the others.
    expect(await isRoleManager(fgaClient, HOLDER, TENANT), 'connections does not imply roles').toBe(false)
    expect(await isAuditReader(fgaClient, HOLDER, TENANT), 'nor the audit ledger').toBe(false)
    // admins hold all of them through `or admin`
    expect(await isRoleManager(fgaClient, 'dev-user', TENANT)).toBe(true)
    expect(await isAuditReader(fgaClient, 'dev-user', TENANT)).toBe(true)
  }, 120_000)
})
