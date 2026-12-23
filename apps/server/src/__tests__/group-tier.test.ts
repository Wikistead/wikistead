// Uses its own tenant so exactly one row admin can be guaranteed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { groupFgaId, groupGrantee, syncMemberGroups } from '../auth/group-sync.js'
import { expansionTuples } from '../routes/roles.js'
import { lastAdminRefusal } from '../auth/last-admin.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_tgrouptier'
const ADMIN = 'dev-user' // the only row admin of tenant_tgrouptier
const MEMBER = 'tgrouptier-user' // synced into GROUP, becomes admin through it
const GROUP = 'OpsTier'
const H = { host: 'tgrouptier.localhost', authorization: 'Bearer dev-token' }
const asTenant = (id: string): Tenant => ({ id, slug: 'tgrouptier', plan: 'free', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb

const devUserTuples = [
  { user: `user:${ADMIN}`, relation: 'member', object: `tenant:${T}` },
  { user: `user:${ADMIN}`, relation: 'admin', object: `tenant:${T}` },
]
const groupAdminTuple = { user: groupGrantee(T, GROUP), relation: 'admin', object: `tenant:${T}` }
const groupMemberTuple = { user: `user:${MEMBER}`, relation: 'member', object: `group:${groupFgaId(T, GROUP)}` }

beforeAll(async () => {
  await admin`INSERT INTO tenants (id, slug, plan) VALUES (${T}, 'tgrouptier', 'free') ON CONFLICT (slug) DO NOTHING`
  // Clear leftovers. Roles with assignments cannot be deleted, so assignments go first.
  await admin`DELETE FROM role_assignments WHERE tenant_id = ${T}`
  await admin`DELETE FROM roles WHERE tenant_id = ${T}`
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${ADMIN}, 'a@tgrouptier.test', 'admin')
              ON CONFLICT (tenant_id, sub) DO UPDATE SET role = 'admin', deactivated_at = NULL`
  await admin`INSERT INTO members (tenant_id, sub, email, role, groups) VALUES (${T}, ${MEMBER}, 'm@tgrouptier.test', 'member', ${admin.array([GROUP])})
              ON CONFLICT (tenant_id, sub) DO UPDATE SET role = 'member', groups = EXCLUDED.groups, deactivated_at = NULL`
  for (const t of [...devUserTuples, groupMemberTuple]) await writeTuples(fgaClient, [t]).catch(() => {})
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(T))
})

afterAll(async () => {
  for (const t of [...devUserTuples, groupMemberTuple, groupAdminTuple]) await deleteTuples(fgaClient, [t]).catch(() => {})
  await admin`DELETE FROM role_assignments WHERE tenant_id = ${T}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${T}`.catch(() => {})
  await admin`DELETE FROM audit_log WHERE tenant_id = ${T}`.catch(() => {})
  await admin`DELETE FROM audit_outbox WHERE tenant_id = ${T}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${T}`.catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
})

describe('admin is not available to custom roles', () => {
  it('a custom tenant role cannot include admin', async () => {
    const r = await app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: { name: 'tgrouptier-usurper', capabilities: ['admin'], scope: 'tenant' } })
    expect(r.statusCode).toBe(400)
  })
  it('expansionTuples writes the admin leaf only with the built-in flag', () => {
    expect(() => expansionTuples('tenant', T, groupGrantee(T, GROUP), 'admin' as never, false)).toThrow(/not assignable/)
    expect(expansionTuples('tenant', T, groupGrantee(T, GROUP), 'admin' as never, true)).toEqual([groupAdminTuple])
  })
})

describe('the tenant tier grant path', () => {
  it('grants admin to a group by name, deriving the FGA id on the server', async () => {
    const r = await app.inject({ method: 'POST', url: '/admin/roles/tenant-tier-assignments', headers: H, payload: { capability: 'admin', groupName: GROUP } })
    expect(r.statusCode).toBe(201)
    expect(r.json().builtin).toBe('admin')
    // read the tuple directly from FGA
    const { tuples } = await fgaClient.read({ user: groupGrantee(T, GROUP), object: `tenant:${T}` })
    expect((tuples ?? []).map((t) => t.key?.relation)).toContain('admin')
  })
  it("group members are admins, including `or admin` relations", async () => {
    expect((await fgaClient.check({ user: `user:${MEMBER}`, relation: 'admin', object: `tenant:${T}` })).allowed).toBe(true)
    expect((await fgaClient.check({ user: `user:${MEMBER}`, relation: 'manage_roles', object: `tenant:${T}` })).allowed).toBe(true)
  })
  it('the assignments list includes the built-in row', async () => {
    const r = await app.inject({ method: 'GET', url: `/admin/roles/assignments?resourceType=tenant&resourceId=${T}`, headers: H })
    expect(r.statusCode).toBe(200)
    const rows = r.json() as { roleId: string | null; roleName: string; builtin?: string; principal: string; groupName?: string }[]
    const b = rows.find((x) => x.builtin === 'admin')
    expect(b, 'the tier row comes back').toBeTruthy()
    expect(b!.roleId).toBeNull()
    expect(b!.roleName).toBe('admin')
    expect(b!.groupName).toBe(GROUP)
    expect(b!.principal).toBe(groupGrantee(T, GROUP))
  })
  it('GET /members lists the groups that grant a person their tier', async () => {
    const r = await app.inject({ method: 'GET', url: '/members', headers: H })
    const m = (r.json().members as { sub: string; groups?: string[] | null }[]).find((x) => x.sub === MEMBER)
    expect(m?.groups).toEqual([GROUP])
  })
  it('refuses a user principal and an unknown capability', async () => {
    const user = await app.inject({ method: 'POST', url: '/admin/roles/tenant-tier-assignments', headers: H, payload: { capability: 'admin', principal: `user:${MEMBER}` } })
    expect(user.statusCode).toBe(400)
    const cap = await app.inject({ method: 'POST', url: '/admin/roles/tenant-tier-assignments', headers: H, payload: { capability: 'edit', groupName: GROUP } })
    expect(cap.statusCode).toBe(400)
  })
  it("granting member replaces the group's admin grant", async () => {
    const r = await app.inject({ method: 'POST', url: '/admin/roles/tenant-tier-assignments', headers: H, payload: { capability: 'member', groupName: GROUP } })
    expect(r.statusCode).toBe(201)
    const rows = (await app.inject({ method: 'GET', url: `/admin/roles/assignments?resourceType=tenant&resourceId=${T}`, headers: H })).json() as { builtin?: string }[]
    expect(rows.filter((x) => x.builtin).map((x) => x.builtin)).toEqual(['member'])
    const { tuples } = await fgaClient.read({ user: groupGrantee(T, GROUP), object: `tenant:${T}` })
    const rels = (tuples ?? []).map((t) => t.key?.relation)
    expect(rels).toContain('member')
    expect(rels, 'the folded admin leaf is gone with its row').not.toContain('admin')
    // restore admin for the tests below
    await app.inject({ method: 'POST', url: '/admin/roles/tenant-tier-assignments', headers: H, payload: { capability: 'admin', groupName: GROUP } })
  })
})

describe('the last-admin floor explains its 409', () => {
  it('demoting the last row admin is refused with the group reason', async () => {
    const r = await app.inject({ method: 'PATCH', url: `/members/${ADMIN}`, headers: H, payload: { role: 'member' } })
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('last_direct_admin')
    expect(r.json().error).toMatch(/directly granted admin must remain/)
  })
  it('removal is refused with the same reason', async () => {
    const r = await app.inject({ method: 'DELETE', url: `/members/${ADMIN}`, headers: H })
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('last_direct_admin')
  })
  it('without a group admin, the refusal uses the ordinary message', async () => {
    // Same helper the routes call, against the same rows, with and without the group grant.
    const withGroup = await lastAdminRefusal(db.sql)
    expect(withGroup.code).toBe('last_direct_admin')
    const [asg] = await db.sql<{ id: string }[]>`
      SELECT id FROM role_assignments WHERE resource_type = 'tenant' AND builtin_capability = 'admin'`
    const del = await app.inject({ method: 'DELETE', url: `/admin/roles/assignments/${asg.id}`, headers: H })
    expect(del.statusCode).toBe(200)
    const without = await lastAdminRefusal(db.sql)
    expect(without.code).toBe('last_admin')
    expect(without.error).not.toBe(withGroup.error)
    const r = await app.inject({ method: 'PATCH', url: `/members/${ADMIN}`, headers: H, payload: { role: 'member' } })
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('last_admin')
  })
})

describe("revoking a group's admin is always allowed", () => {
  it('revoke works with one row admin and no customRoles entitlement', async () => {
    const grant = await app.inject({ method: 'POST', url: '/admin/roles/tenant-tier-assignments', headers: H, payload: { capability: 'admin', groupName: GROUP } })
    expect(grant.statusCode).toBe(201)
    const { registerEntitlementsResolver, resetEntitlementsResolver, UNLIMITED } = await import('@wikistead/entitlements')
    try {
      registerEntitlementsResolver(() => ({ ...UNLIMITED, customRoles: false }))
      // granting a custom role assignment stays behind the plan gate
      const paid = await app.inject({ method: 'POST', url: '/admin/roles/no-such-role/assignments', headers: H, payload: { resourceType: 'tenant', resourceId: T, groupName: GROUP } })
      expect(paid.statusCode).toBe(403)
      // but granting a built-in tier needs no plan
      const tier = await app.inject({ method: 'POST', url: '/admin/roles/tenant-tier-assignments', headers: H, payload: { capability: 'admin', groupName: GROUP } })
      expect([200, 201]).toContain(tier.statusCode)
      // Revoking works with only one row admin and no entitlement, so admin can always be taken off a group.
      const [asg] = await db.sql<{ id: string }[]>`
        SELECT id FROM role_assignments WHERE resource_type = 'tenant' AND builtin_capability = 'admin'`
      const del = await app.inject({ method: 'DELETE', url: `/admin/roles/assignments/${asg.id}`, headers: H })
      expect(del.statusCode).toBe(200)
      expect(del.json().removed).toBe(true)
    } finally {
      resetEntitlementsResolver()
    }
    const { tuples } = await fgaClient.read({ user: groupGrantee(T, GROUP), object: `tenant:${T}` })
    expect((tuples ?? []).map((t) => t.key?.relation)).not.toContain('admin')
    expect((await fgaClient.check({ user: `user:${MEMBER}`, relation: 'admin', object: `tenant:${T}` })).allowed).toBe(false)
  })
})

describe('assigning a custom role replaces the tier', () => {
  it('an admin tier grant gives way to the custom role', async () => {
    await app.inject({ method: 'POST', url: '/admin/roles/tenant-tier-assignments', headers: H, payload: { capability: 'admin', groupName: GROUP } })
    const mk = await app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: { name: 'tgrouptier-roundtrip', capabilities: ['createSpaces'], scope: 'tenant' } })
    expect(mk.statusCode).toBe(201)
    const roleId = mk.json().id as string
    const asg = await app.inject({ method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: H, payload: { resourceType: 'tenant', resourceId: T, principal: groupGrantee(T, GROUP) } })
    expect(asg.statusCode, asg.body).toBe(201)
    const rows = (await app.inject({ method: 'GET', url: `/admin/roles/assignments?resourceType=tenant&resourceId=${T}`, headers: H })).json() as { id: string; builtin?: string; roleName: string; principal: string; groupName?: string }[]
    const mine = rows.filter((r) => r.principal === groupGrantee(T, GROUP))
    expect(mine.map((r) => r.roleName), 'only the custom role remains').toEqual(['tgrouptier-roundtrip'])
    // The replacement inherits the typed name. Without it the group would show as unknown.
    expect(rows.find((r) => r.principal === groupGrantee(T, GROUP))!.groupName).toBe(GROUP)
    // Unassign first: a role with live assignments cannot be deleted.
    const [ra] = rows.filter((r) => r.principal === groupGrantee(T, GROUP))
    await app.inject({ method: 'DELETE', url: `/admin/roles/assignments/${ra.id}`, headers: H })
    const rmRole = await app.inject({ method: 'DELETE', url: `/admin/roles/${roleId}`, headers: H })
    expect(rmRole.statusCode).toBe(204)
  })
})
