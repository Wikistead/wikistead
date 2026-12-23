// A principal holds one tenant role, enforced by the server. Two assignments through the API leave only
// the second, and the first role's capabilities are removed from the list and from FGA.
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const SUBJECT = `roleconverge-${STAMP}`
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

let app: FastifyInstance
let db: TenantDb
let roleA = ''
let roleB = ''

const makeRole = async (name: string, capabilities: string[]): Promise<string> => {
  const res = await app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: { name, capabilities, scope: 'tenant' } })
  expect(res.statusCode, res.body).toBe(201)
  return (res.json() as { id: string }).id
}
const assign = (roleId: string) => app.inject({
  method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: H,
  payload: { resourceType: 'tenant', resourceId: TENANT, principal: `user:${SUBJECT}` },
})
// Tenant capabilities are relations on the tenant object. Query FGA directly, since the capability
// helper only covers resource capabilities.
const holds = async (relation: string): Promise<boolean> =>
  (await fgaClient.check({ user: `user:${SUBJECT}`, relation, object: `tenant:${TENANT}` })).allowed === true
const rows = () => admin<{ id: string; role_id: string }[]>`
  SELECT id, role_id FROM role_assignments
  WHERE resource_type = 'tenant' AND resource_id = ${TENANT} AND principal = ${`user:${SUBJECT}`}`

beforeAll(async () => {
  // The route refuses a principal with no members row.
  await seatMembers(admin, TENANT, [SUBJECT])
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  roleA = await makeRole(`roleconverge-a-${STAMP}`, ['createSpaces'])
  roleB = await makeRole(`roleconverge-b-${STAMP}`, ['issueApiKeys'])
}, 120_000)

afterAll(async () => {
  await unseatMembers(admin, TENANT, [SUBJECT])
  await admin`DELETE FROM role_assignments WHERE principal = ${`user:${SUBJECT}`}`.catch(() => {})
  await admin`DELETE FROM roles WHERE id IN (${roleA}, ${roleB})`.catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('tenant roles replace each other', () => {
  it('leaves one row after a second assignment', async () => {
    expect((await assign(roleA)).statusCode).toBe(201)
    expect((await rows()).length, 'the first one landed').toBe(1)

    expect((await assign(roleB)).statusCode, 'second assignment replaces the first').toBe(201)
    const after = await rows()
    expect(after.length, 'one role expected').toBe(1)
    expect(after[0]!.role_id, 'should be the new role').toBe(roleB)
  }, 120_000)

  it('removes the replaced role\'s capabilities', async () => {
    // `createSpaces` came from role A, `issueApiKeys` from role B.
    expect(await holds('space_creator'), 'the replaced role stopped granting').toBe(false)
    expect(await holds('api_key_issue'), 'and the new one grants').toBe(true)
  }, 120_000)

  it('refuses re-assigning the same role and changes nothing', async () => {
    // The duplicate check returns 409 before the replacement sweep, which deletes by id and would
    // otherwise remove the role and then refuse to add it back.
    expect((await assign(roleB)).statusCode).toBe(409)
    const after = await rows()
    expect(after.length, 'should be unchanged').toBe(1)
    expect(after[0]!.role_id).toBe(roleB)
    expect(await holds('api_key_issue'), 'and they still hold what it grants').toBe(true)
  }, 120_000)
})
