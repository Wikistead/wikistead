import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { registerEntitlementsResolver, resetEntitlementsResolver, UNLIMITED } from '@wikistead/entitlements'
import { fgaClient, check, writeTuples } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { buildApp } from '../app.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, grantPageAccess } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
const driver = new LogicalSearchDriver()

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
let spaceId: string
let pageId: string
const P = (id: string) => ({ type: 'page' as const, id })

async function makeRole(name: string, capabilities: string[]): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: { name, capabilities } })
  expect(r.statusCode, `create role ${name}`).toBe(201)
  return (r.json() as { id: string }).id
}
const seated = new Set<string>() // members added by this file
async function assign(roleId: string, resourceType: string, resourceId: string, principal: string) {
  // The assign route requires the user principal to be a member.
  if (principal.startsWith('user:')) {
    seated.add(principal.slice('user:'.length))
    await seatMembers(admin, tenant.id, [principal.slice('user:'.length)])
  }
  return app.inject({ method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: H, payload: { resourceType, resourceId, principal } })
}
async function unassign(assignmentId: string) {
  return app.inject({ method: 'DELETE', url: `/admin/roles/assignments/${assignmentId}`, headers: H })
}

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  app = await buildApp()
  await app.ready()
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'roleassign' })).id
  pageId = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'assign target' })).id
  // Publish-shape tuples so space-scoped capabilities can reach the page.
  await writeTuples(fgaClient, [
    { user: `space:${spaceId}`, relation: 'space', object: `page:${pageId}` },
    { user: 'user:*', relation: 'published', object: `page:${pageId}` },
    { user: 'share_link:*', relation: 'published', object: `page:${pageId}` },
  ])
}, 60_000)

afterAll(async () => {
  await unseatMembers(admin, tenant.id, [...seated])
  resetEntitlementsResolver()
  // Delete only this file's roles, since other suites share `tenant_dev`. Their assignments cascade.
  await admin`DELETE FROM role_assignments WHERE tenant_id = ${tenant.id} AND role_id IN (SELECT id FROM roles WHERE tenant_id = ${tenant.id} AND name LIKE 'roleassign%')`
  await admin`DELETE FROM roles WHERE tenant_id = ${tenant.id} AND name LIKE 'roleassign%'`
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await app?.close()
  await db.release()
  await pool.end()
  await admin.end()
}, 60_000)

describe('role assignment expansion', () => {
  it('assign grants the capabilities and records them, and unassign reverts', async () => {
    const roleId = await makeRole('roleassign-recycler', ['delete', 'view'])
    const u = 'user:roleassign-alice'
    const res = await assign(roleId, 'page', pageId, u)
    expect(res.statusCode).toBe(201)
    const { id: asgId, ownedCapabilities } = res.json() as { id: string; ownedCapabilities: string[] }
    expect(ownedCapabilities.sort()).toEqual(['delete', 'view'])
    expect(await check(fgaClient, u, 'delete', P(pageId))).toBe(true)
    expect(await check(fgaClient, u, 'view', P(pageId))).toBe(true)
    expect(await check(fgaClient, u, 'edit', P(pageId))).toBe(false)
    // the assignment is listed on the resource
    const list = (await app.inject({ method: 'GET', url: `/admin/roles/assignments?resourceType=page&resourceId=${pageId}`, headers: H })).json() as { principal: string; roleName: string }[]
    expect(list.some((a) => a.principal === u && a.roleName === 'roleassign-recycler')).toBe(true)
    // duplicate assignment → 409
    expect((await assign(roleId, 'page', pageId, u)).statusCode).toBe(409)

    expect((await unassign(asgId)).statusCode).toBe(200) // 200 with a payload
    expect(await check(fgaClient, u, 'delete', P(pageId))).toBe(false)
    expect(await check(fgaClient, u, 'view', P(pageId))).toBe(false)
  })

  it('a capability shared by two roles survives until both are unassigned', async () => {
    const r1 = await makeRole('roleassign-del-a', ['delete'])
    const r2 = await makeRole('roleassign-del-b', ['delete', 'comment'])
    const u = 'user:roleassign-bob'
    const a1 = (await assign(r1, 'page', pageId, u)).json() as { id: string; ownedCapabilities: string[] }
    const a2res = await assign(r2, 'page', pageId, u)
    const a2 = a2res.json() as { id: string; ownedCapabilities: string[] }
    // The delete tuple already exists, so the second assignment does not own it.
    expect(a2.ownedCapabilities).not.toContain('delete')
    expect(a2.ownedCapabilities).toContain('comment')

    expect((await unassign(a1.id)).statusCode).toBe(200)
    // r2 still includes 'delete', and ownership moves to r2's assignment so the tuple is not orphaned.
    expect(await check(fgaClient, u, 'delete', P(pageId)), 'shared leaf survives the first unassign').toBe(true)
    expect((await unassign(a2.id)).statusCode).toBe(200)
    expect(await check(fgaClient, u, 'delete', P(pageId)), 'the last assignment removes it').toBe(false)
    expect(await check(fgaClient, u, 'comment', P(pageId)), 'comment leaf removed with its owner').toBe(false)
  })

  it('a directly granted capability survives role unassign', async () => {
    const u = 'user:roleassign-carol'
    await grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user', grantee: u, relation: 'share' })
    const roleId = await makeRole('roleassign-sharer', ['share', 'settings'])
    const res = await assign(roleId, 'page', pageId, u)
    const a = res.json() as { id: string; ownedCapabilities: string[] }
    expect(a.ownedCapabilities, 'the existing direct grant is not owned').not.toContain('share')
    expect(a.ownedCapabilities).toContain('settings')
    expect((await unassign(a.id)).statusCode).toBe(200)
    expect(await check(fgaClient, u, 'share', P(pageId)), 'the direct grant survives').toBe(true)
    expect(await check(fgaClient, u, 'settings', P(pageId)), 'the owned leaf is removed').toBe(false)
  })

  it('space-scope assignment reaches pages, including comment', async () => {
    const roleId = await makeRole('roleassign-publisher', ['publish'])
    const u = 'user:roleassign-dave'
    const res = await assign(roleId, 'space', spaceId, u)
    expect(res.statusCode).toBe(201)
    const a = res.json() as { id: string }
    expect(await check(fgaClient, u, 'publish', P(pageId)), 'publisher reaches the published page via the space').toBe(true)
    expect(await check(fgaClient, u, 'edit', P(pageId))).toBe(false)
    expect((await unassign(a.id)).statusCode).toBe(200)
    expect(await check(fgaClient, u, 'publish', P(pageId))).toBe(false)

    // `comment` has a space relation (space#commenter). It grants comment but not edit.
    const commentRole = await makeRole('roleassign-commenter', ['comment', 'view'])
    const ok = await assign(commentRole, 'space', spaceId, u)
    expect(ok.statusCode, 'comment is assignable at space scope').toBe(201)
    const c = ok.json() as { id: string }
    expect(await check(fgaClient, u, 'comment', P(pageId)), 'the space grant reaches the page').toBe(true)
    expect(await check(fgaClient, u, 'edit', P(pageId)), 'and confers no edit').toBe(false)
    expect((await unassign(c.id)).statusCode).toBe(200)
    expect(await check(fgaClient, u, 'comment', P(pageId)), 'revoked cleanly').toBe(false)
  })

  it('rejects guest principals and refuses assign when the entitlement is off', async () => {
    const roleId = await makeRole('roleassign-gate', ['view'])
    for (const principal of ['share_link:roleassign-x', 'user:*', 'page:whatever']) {
      const r = await assign(roleId, 'page', pageId, principal)
      expect(r.statusCode, principal).toBe(400)
    }
    registerEntitlementsResolver(() => ({ ...UNLIMITED, customRoles: false }))
    try {
      expect((await assign(roleId, 'page', pageId, 'user:roleassign-eve')).statusCode).toBe(403)
      // The entitlement gate applies to granting only. Blocking revocation would strand grants after a
      // downgrade. An unknown assignment id is a 404.
      expect((await unassign('any-id')).statusCode).toBe(404)
    } finally {
      resetEntitlementsResolver()
    }
  })
})

describe('role-edit re-expansion', () => {
  it('adding or removing a capability updates every live assignment', async () => {
    const r1 = await makeRole('roleassign-evolve', ['view'])
    const r2 = await makeRole('roleassign-cover', ['delete'])
    const u = 'user:roleassign-frank'
    const a1 = (await assign(r1, 'page', pageId, u)).json() as { id: string }
    const a2 = (await assign(r2, 'page', pageId, u)).json() as { id: string }
    try {
      expect(await check(fgaClient, u, 'delete', P(pageId))).toBe(true) // via r2
      // Add delete and settings to r1. r2 already owns delete.
      const put1 = await app.inject({ method: 'PUT', url: `/admin/roles/${r1}`, headers: H, payload: { name: 'roleassign-evolve', capabilities: ['view', 'delete', 'settings'] } })
      expect(put1.statusCode).toBe(200)
      expect(await check(fgaClient, u, 'settings', P(pageId)), 'added capability granted live').toBe(true)
      // Remove them again: settings is revoked, delete stays because r2 covers it.
      const put2 = await app.inject({ method: 'PUT', url: `/admin/roles/${r1}`, headers: H, payload: { name: 'roleassign-evolve', capabilities: ['view'] } })
      expect(put2.statusCode).toBe(200)
      expect(await check(fgaClient, u, 'settings', P(pageId)), 'removed capability revoked everywhere').toBe(false)
      expect(await check(fgaClient, u, 'delete', P(pageId)), 'a leaf another role still covers survives').toBe(true)
      // Removing delete from r2 removes the last source.
      const put3 = await app.inject({ method: 'PUT', url: `/admin/roles/${r2}`, headers: H, payload: { name: 'roleassign-cover', capabilities: ['comment'] } })
      expect(put3.statusCode).toBe(200)
      expect(await check(fgaClient, u, 'delete', P(pageId)), 'last covering source removes the leaf').toBe(false)
      expect(await check(fgaClient, u, 'comment', P(pageId)), 'swap-in capability granted').toBe(true)
    } finally {
      await unassign(a1.id)
      await unassign(a2.id)
    }
  })

  it('a direct grant survives a role edit and resource roles refuse tenant capabilities', async () => {
    const u = 'user:roleassign-grace'
    await grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user', grantee: u, relation: 'publish' })
    const roleId = await makeRole('roleassign-pub2', ['publish', 'view'])
    const a = (await assign(roleId, 'page', pageId, u)).json() as { id: string }
    const sAsg = (await assign(roleId, 'space', spaceId, 'user:roleassign-heidi')).json() as { id: string }
    try {
      // Remove publish from the role: the direct grant predates the assignment, so it stays.
      const put = await app.inject({ method: 'PUT', url: `/admin/roles/${roleId}`, headers: H, payload: { name: 'roleassign-pub2', capabilities: ['view'] } })
      expect(put.statusCode).toBe(200)
      expect(await check(fgaClient, u, 'publish', P(pageId)), 'direct grant survives the role edit').toBe(true)
      // A resource role cannot carry a tenant capability.
      const bad = await app.inject({ method: 'PUT', url: `/admin/roles/${roleId}`, headers: H, payload: { name: 'roleassign-pub2', capabilities: ['view', 'createSpaces'] } })
      expect(bad.statusCode).toBe(400)
      const [role] = await admin<{ capabilities: string[] }[]>`SELECT capabilities FROM roles WHERE id = ${roleId}`
      expect(role!.capabilities).toEqual(['view'])
    } finally {
      await unassign(a.id)
      await unassign(sAsg.id)
    }
  })

  // The gated assignment list names its user principals. The arbitrary-sub lookup
  // (/members/identities) must still disclose only customized profiles.
  it('names users on the gated list but not through sub lookup', async () => {
    const sub = 'roleassign-named'
    // A member with only an OIDC display_name: no override, no avatar.
    await admin`INSERT INTO members (tenant_id, sub, role, display_name) VALUES (${tenant.id}, ${sub}, 'member', 'Naomi Ito')
                ON CONFLICT (tenant_id, sub) DO UPDATE SET display_name = 'Naomi Ito', display_name_override = NULL, avatar_image_key = NULL`
    const roleId = await makeRole('roleassign-named-role', ['view'])
    const a = (await assign(roleId, 'space', spaceId, `user:${sub}`)).json() as { id: string }
    try {
      const list = (await app.inject({ method: 'GET', url: `/admin/roles/assignments?resourceType=space&resourceId=${spaceId}`, headers: H }))
        .json() as { principal: string; displayName?: string | null }[]
      const row = list.find((r) => r.principal === `user:${sub}`)
      expect(row, 'the assignment is listed').toBeTruthy()
      expect(row!.displayName, 'resolves to the OIDC name, not the sub').toBe('Naomi Ito')

      // Group principals are not resolved through the member table.
      const gAsg = (await assign(roleId, 'space', spaceId, 'group:roleassign-grp#member')).json() as { id: string }
      try {
        const withGroup = (await app.inject({ method: 'GET', url: `/admin/roles/assignments?resourceType=space&resourceId=${spaceId}`, headers: H }))
          .json() as { principal: string; displayName?: string | null }[]
        expect(withGroup.find((r) => r.principal.startsWith('group:'))!.displayName, 'groups are not name-resolved').toBeUndefined()
      } finally { await unassign(gAsg.id) }

      // The sub lookup still returns customized profiles only.
      const probe = (await app.inject({ method: 'POST', url: '/members/identities', headers: H, payload: { subs: [sub] } }))
        .json() as { identities: Record<string, unknown> }
      expect(probe.identities[sub], 'not disclosed by sub lookup').toBeUndefined()
    } finally {
      await unassign(a.id)
      await admin`DELETE FROM members WHERE tenant_id = ${tenant.id} AND sub = ${sub}`.catch(() => {})
    }
  })
})
