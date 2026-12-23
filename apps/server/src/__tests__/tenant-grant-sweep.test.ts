// Removing a member removes their tenant-scope grants (`space_creator`, `api_key_issue` and the other
// tenant verbs), both tuples and assignment rows, so rejoining does not restore them silently.
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { sweepMemberDirectGrants } from '../routes/members.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const SUB = `grantsweep-${STAMP}`
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

let app: FastifyInstance
let db: TenantDb
let roleId = ''

const holds = async (relation: string): Promise<boolean> =>
  (await fgaClient.check({ user: `user:${SUB}`, relation, object: `tenant:${TENANT}` })).allowed === true
const rows = async (): Promise<number> =>
  Number((await admin<{ n: string }[]>`SELECT count(*) AS n FROM role_assignments
    WHERE resource_type = 'tenant' AND resource_id = ${TENANT} AND principal = ${`user:${SUB}`}`)[0]!.n)

beforeAll(async () => {
  // The role holder must be a member, so the fixture adds one.
  await seatMembers(admin, TENANT, [SUB])
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  const res = await app.inject({ method: 'POST', url: '/admin/roles', headers: H,
    payload: { name: `grantsweep-${STAMP}`, capabilities: ['createSpaces'], scope: 'tenant' } })
  expect(res.statusCode, res.body).toBe(201)
  roleId = (res.json() as { id: string }).id
  const assign = await app.inject({ method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: H,
    payload: { resourceType: 'tenant', resourceId: TENANT, principal: `user:${SUB}` } })
  expect(assign.statusCode, assign.body).toBe(201)
}, 180_000)

afterAll(async () => {
  await unseatMembers(admin, TENANT, [SUB])
  await admin`DELETE FROM role_assignments WHERE principal = ${`user:${SUB}`}`.catch(() => {})
  await admin`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('tenant-scope grants on member removal', () => {
  it('exists before the removal', async () => {
    expect(await holds('space_creator'), 'the role conferred it').toBe(true)
    expect(await rows(), 'and the row that owns it exists').toBe(1)
  }, 120_000)

  it('removes both the tuple and the row', async () => {
    await sweepMemberDirectGrants(db, fgaClient, app.searchDriver, { tenantId: TENANT, sub: SUB })
    expect(await holds('space_creator'), 'rejoining must not restore it').toBe(false)
    expect(await rows(), 'and so is the row, so no ledger claims otherwise').toBe(0)
  }, 120_000)
})
