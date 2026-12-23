// The assignments list shows group names and hides the hashed group id. An orphaned id has no
// groupName, and no name field carries the raw hash.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { groupFgaId } from '../auth/group-sync.js'
import { createSpace, deleteSpace, listAllSpaceAccess } from '../routes/spaces.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const OWNER = 'dev-user'
const GROUP = `gna-engineering-${STAMP}`
const MEMBER_SUB = `gna-member-${STAMP}`

let app: FastifyInstance
let db: TenantDb
let spaceId = ''
let roleId = ''

const dev = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: `gna-${STAMP}` })).id
  roleId = `gna-role-${STAMP}`
  await adminPool`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${roleId}, ${TENANT}, ${`gna-${STAMP}`}, ARRAY['view']::text[], 'resource')`
  // the reverse lookup reads names from members' IdP groups
  await adminPool`INSERT INTO members (tenant_id, sub, display_name, groups) VALUES (${TENANT}, ${MEMBER_SUB}, ${'GNA Member'}, ${[GROUP]})`
}, 120_000)

afterAll(async () => {
  await adminPool`DELETE FROM role_assignments WHERE resource_id = ${spaceId}`.catch(() => {})
  await adminPool`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
  await adminPool`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub = ${MEMBER_SUB}`.catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  await adminPool`DELETE FROM search_outbox WHERE tenant_id = ${TENANT}`.catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

const HEX24 = /^[0-9a-f]{24}$/

describe('group assignments show the group name, not the hash', () => {
  it('lists a group assignment with its groupName and no raw hash', async () => {
    const res = await app.inject({
      method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: dev,
      payload: { resourceType: 'space', resourceId: spaceId, groupName: GROUP },
    })
    expect(res.statusCode).toBe(201)
    const list = await app.inject({ method: 'GET', url: `/admin/roles/assignments?resourceType=space&resourceId=${spaceId}`, headers: dev })
    expect(list.statusCode).toBe(200)
    const rows = list.json() as { principal: string; roleName: string; groupName?: string; displayName?: string | null }[]
    const row = rows.find((r) => r.principal.startsWith('group:'))
    expect(row, 'the group assignment lists').toBeTruthy()
    expect(row!.principal, 'principal is the derived id').toContain(groupFgaId(TENANT, GROUP))
    expect(row!.groupName, 'group name for display').toBe(GROUP)
    for (const r of rows) {
      for (const v of [r.roleName, r.groupName, r.displayName]) {
        if (typeof v === 'string') expect(v, `a name field must never be the raw hash (${JSON.stringify(r)})`).not.toMatch(HEX24)
      }
    }
  }, 120_000)

  it('an orphaned group id lists without a groupName', async () => {
    // Simulate a group renamed or emptied at the IdP.
    const ghost = `group:${groupFgaId(TENANT, `gna-ghost-${STAMP}`)}#member`
    await adminPool`INSERT INTO role_assignments (id, tenant_id, role_id, resource_type, resource_id, principal, owned_capabilities, origin)
      VALUES (${randomUUID()}, ${TENANT}, ${roleId}, 'space', ${spaceId}, ${ghost}, ARRAY['view']::text[], 'manual')`
    const list = await app.inject({ method: 'GET', url: `/admin/roles/assignments?resourceType=space&resourceId=${spaceId}`, headers: dev })
    const rows = list.json() as { principal: string; groupName?: string }[]
    const row = rows.find((r) => r.principal === ghost)
    expect(row, 'orphan row still listed').toBeTruthy()
    expect(row!.groupName, 'no name').toBeUndefined()
  }, 120_000)

  // A mapping stores the group name, so its assignments are named even when the group is empty.
  it('a mapping-derived row is named even when the group is empty', async () => {
    const orphanGroup = `gna-mapped-orphan-${STAMP}`
    const principal = `group:${groupFgaId(TENANT, orphanGroup)}#member`
    const assignmentId = randomUUID()
    await adminPool`INSERT INTO role_assignments (id, tenant_id, role_id, resource_type, resource_id, principal, owned_capabilities, origin)
      VALUES (${assignmentId}, ${TENANT}, ${roleId}, 'space', ${spaceId}, ${principal}, ARRAY['view']::text[], 'mapping')`
    await adminPool`INSERT INTO group_role_mappings (id, tenant_id, group_name, role_id, resource_type, resource_id, assignment_id, created_by)
      VALUES (${randomUUID()}, ${TENANT}, ${orphanGroup}, ${roleId}, 'space', ${spaceId}, ${assignmentId}, ${OWNER})`
    try {
      const list = await app.inject({ method: 'GET', url: `/admin/roles/assignments?resourceType=space&resourceId=${spaceId}`, headers: dev })
      const row = (list.json() as { principal: string; groupName?: string; managed?: boolean }[]).find((r) => r.principal === principal)
      expect(row!.groupName, 'name from the mapping').toBe(orphanGroup)
      expect(row!.managed, 'marked managed').toBe(true)
    } finally {
      await adminPool`DELETE FROM group_role_mappings WHERE assignment_id = ${assignmentId}`.catch(() => {})
      await adminPool`DELETE FROM role_assignments WHERE id = ${assignmentId}`.catch(() => {})
    }
  }, 120_000)

  // The space member list uses the same helper.
  it('the space member list names a mapping-owned grant too', async () => {
    const orphanGroup = `gna-mapped-orphan2-${STAMP}`
    const principal = `group:${groupFgaId(TENANT, orphanGroup)}#member`
    const assignmentId = randomUUID()
    await adminPool`INSERT INTO role_assignments (id, tenant_id, builtin_capability, resource_type, resource_id, principal, owned_capabilities, origin)
      VALUES (${assignmentId}, ${TENANT}, 'view', 'space', ${spaceId}, ${principal}, ARRAY['view']::text[], 'mapping')`
    await adminPool`INSERT INTO group_role_mappings (id, tenant_id, group_name, builtin_capability, resource_type, resource_id, assignment_id, created_by)
      VALUES (${randomUUID()}, ${TENANT}, ${orphanGroup}, 'view', 'space', ${spaceId}, ${assignmentId}, ${OWNER})`
    await writeTuples(fgaClient, [
      { user: principal, relation: 'viewer', object: `space:${spaceId}` },
      { user: principal, relation: 'viewer_member', object: `space:${spaceId}` },
    ])
    try {
      const rows = await listAllSpaceAccess(fgaClient, db, { spaceId, tenantId: TENANT, userId: OWNER })
      const row = rows.find((r) => r.grantee === principal)
      expect(row!.groupName, 'group name resolved').toBe(orphanGroup)
    } finally {
      await deleteTuples(fgaClient, [
        { user: principal, relation: 'viewer', object: `space:${spaceId}` },
        { user: principal, relation: 'viewer_member', object: `space:${spaceId}` },
      ]).catch(() => {})
      await adminPool`DELETE FROM group_role_mappings WHERE assignment_id = ${assignmentId}`.catch(() => {})
      await adminPool`DELETE FROM role_assignments WHERE id = ${assignmentId}`.catch(() => {})
    }
  }, 120_000)
})
