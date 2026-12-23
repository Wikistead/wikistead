// Uses its own tenant: removing the members grant on the shared dev tenant would 403 other files'
// createSpace calls.
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { registerEntitlementsResolver, resetEntitlementsResolver, UNLIMITED } from '@wikistead/entitlements'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { buildApp } from '../app.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { resolveCapabilities } from '../routes/account.js'
import { provisionTenant } from '../auth/provisioning.js'
import { ensureMembers } from './helpers/membership.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const SLUG = 'tcroles'
const H = { host: `${SLUG}.localhost`, authorization: 'Bearer dev-token' }
const driver = new LogicalSearchDriver()

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
const MEMBER = 'tcroles-member'
// "All members may create" is a userset over this tenant's members. A `user:*` wildcard would reach beyond them.
const wildcard = () => ({ user: `tenant:${tenant.id}#member`, relation: 'space_creator', object: `tenant:${tenant.id}` })

// `tenant` is not a ResourceRef type, so check the raw relation.
const creatorCheck = async (user: string, tenantId: string) => {
  const { allowed } = await fgaClient.check({ user, relation: 'space_creator', object: `tenant:${tenantId}` })
  return !!allowed
}
const canCreate = (sub: string) => creatorCheck(`user:${sub}`, tenant.id)

async function makeRole(name: string, capabilities: string[], scope?: string) {
  return app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: { name, capabilities, ...(scope ? { scope } : {}) } })
}
const seated = new Set<string>() // subs this file seated, removed in afterAll
async function assign(roleId: string, resourceType: string, resourceId: string, principal: string) {
  // The route refuses a principal with no members row, so seat them first.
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
  const registry = new TenantRegistry(pool)
  let t = await registry.findBySlug(SLUG)
  if (!t) {
    // With dev-user as admin, the dev bearer is a tenant admin here.
    await provisionTenant(fgaClient, { slug: SLUG, plan: 'free', admin: { sub: 'dev-user' } })
    t = await registry.findBySlug(SLUG)
  }
  tenant = t!
  db = await acquireTenantDb(tenant)
  app = await buildApp()
  await app.ready()
  // The throwaway tenant's plan has few entitlements, so the baseline is unlimited.
  registerEntitlementsResolver(() => UNLIMITED)
  // Restore the default members grant. MEMBER must be a real member for it to apply.
  await writeTuples(fgaClient, [wildcard()]).catch(() => {})
  await ensureMembers(tenant.id, [MEMBER])
}, 60_000)

afterAll(async () => {
  await unseatMembers(admin, tenant.id, [...seated])
  resetEntitlementsResolver()
  await writeTuples(fgaClient, [wildcard()]).catch(() => {}) // restore the seeded default
  // Delete only this file's roles, since other suites share tenants and audit assertions.
  await admin`DELETE FROM role_assignments WHERE tenant_id = ${tenant.id} AND role_id IN (SELECT id FROM roles WHERE tenant_id = ${tenant.id} AND name LIKE 'tcroles%')`
  await admin`DELETE FROM roles WHERE tenant_id = ${tenant.id} AND name LIKE 'tcroles%'`
  await app?.close()
  await db.release()
  await pool.end()
  await admin.end()
}, 60_000)

describe('tenant-scope custom roles', () => {
  // Roles do not stack at tenant scope: a second assignment replaces the first, and the capability
  // must not drop during the swap.
  it('a createSpaces role grants creation, survives replacement and is revoked on unassign', async () => {
    await deleteTuples(fgaClient, [wildcard()]).catch(() => {})
    try {
      expect(await canCreate(MEMBER)).toBe(false)

      const r1 = await makeRole('tcroles-creator', ['createSpaces'], 'tenant')
      expect(r1.statusCode).toBe(201)
      expect((r1.json() as { scope: string }).scope).toBe('tenant')
      const role1 = (r1.json() as { id: string }).id
      const a1 = await assign(role1, 'tenant', tenant.id, `user:${MEMBER}`)
      expect(a1.statusCode).toBe(201)
      expect(await canCreate(MEMBER), 'assignment expanded to tenant#space_creator').toBe(true)
      const s = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: MEMBER, plan: tenant.plan, name: 'tcroles-made' })
      await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: s.id, userId: MEMBER })

      // The new role is written before the old one is removed.
      const r2 = await makeRole('tcroles-creator2', ['createSpaces'], 'tenant')
      const role2 = (r2.json() as { id: string }).id
      const a2 = await assign(role2, 'tenant', tenant.id, `user:${MEMBER}`)
      expect(a2.statusCode).toBe(201)
      expect(await canCreate(MEMBER), 'the capability survives the replacement').toBe(true)
      const left = await admin<{ id: string }[]>`
        SELECT id FROM role_assignments WHERE resource_type = 'tenant' AND resource_id = ${tenant.id} AND principal = ${`user:${MEMBER}`}`
      expect(left.length, 'replaced assignment is removed').toBe(1)
      expect((await unassign((a2.json() as { id: string }).id)).statusCode).toBe(200)
      expect(await canCreate(MEMBER), 'unassign revokes').toBe(false)
    } finally {
      await writeTuples(fgaClient, [wildcard()]).catch(() => {})
    }
  })

  it('resource and tenant capabilities are separate, and a role assigns only at its scope', async () => {
    const bad1 = await makeRole('tcroles-badres', ['view', 'createSpaces'])
    expect(bad1.statusCode, 'a resource role cannot bundle createSpaces').toBe(400)
    const bad2 = await makeRole('tcroles-badten', ['edit'], 'tenant')
    expect(bad2.statusCode, 'a tenant role cannot bundle edit').toBe(400)

    const tRole = (await makeRole('tcroles-scopet', ['createSpaces'], 'tenant')).json() as { id: string }
    const sRole = (await makeRole('tcroles-scoper', ['view'])).json() as { id: string }
    const sp = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'tcroles-sc' })
    try {
      expect((await assign(tRole.id, 'space', sp.id, `user:${MEMBER}`)).statusCode, 'tenant role at space scope').toBe(400)
      expect((await assign(sRole.id, 'tenant', tenant.id, `user:${MEMBER}`)).statusCode, 'resource role at tenant scope').toBe(400)
    } finally {
      await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: sp.id, userId: 'dev-user' })
    }
  })

  it('share_link and user:* principals are refused at tenant scope', async () => {
    const role = (await makeRole('tcroles-guest', ['createSpaces'], 'tenant')).json() as { id: string }
    expect((await assign(role.id, 'tenant', tenant.id, 'share_link:evil')).statusCode).toBe(400)
    expect((await assign(role.id, 'tenant', tenant.id, 'user:*')).statusCode).toBe(400)
  })

  it('custom tenant roles need customRoles and the default-role toggle does not', async () => {
    registerEntitlementsResolver(() => ({ ...UNLIMITED, customRoles: false }))
    try {
      expect((await makeRole('tcroles-noent', ['createSpaces'], 'tenant')).statusCode, 'define needs the entitlement').toBe(403)

      // The default-role toggle works on every plan and reports admin as locked on.
      const g1 = await app.inject({ method: 'GET', url: '/admin/roles/tenant-defaults', headers: H })
      expect(g1.statusCode).toBe(200)
      expect((g1.json() as { admin: { locked: boolean } }).admin.locked).toBe(true)
      const off = await app.inject({ method: 'PATCH', url: '/admin/roles/tenant-defaults', headers: H, payload: { memberCreateSpaces: false } })
      expect(off.statusCode).toBe(200)
      expect(await canCreate(MEMBER), 'the members grant is gone → a plain member cannot create').toBe(false)
      expect(await canCreate('dev-user'), 'admin still passes via or-admin').toBe(true)
      const on = await app.inject({ method: 'PATCH', url: '/admin/roles/tenant-defaults', headers: H, payload: { memberCreateSpaces: true } })
      expect(on.statusCode).toBe(200)
      const g2 = await app.inject({ method: 'GET', url: '/admin/roles/tenant-defaults', headers: H })
      expect((g2.json() as { member: { createSpaces: boolean } }).member.createSpaces).toBe(true)
      expect(await canCreate(MEMBER), 'grant restored').toBe(true)
    } finally {
      registerEntitlementsResolver(() => UNLIMITED)
    }
  })

  it('assigning at another tenant\'s id returns 404 and writes nothing there', async () => {
    const role = (await makeRole('tcroles-bind', ['createSpaces'], 'tenant')).json() as { id: string }
    const evil = await assign(role.id, 'tenant', 'tenant_dev', `user:${MEMBER}`)
    expect(evil.statusCode, 'cross-tenant assignment refused (uniform 404)').toBe(404)
    // Read the tuple. check() could pass anyway if that tenant grants MEMBER creation.
    const { tuples } = await fgaClient.read({ user: `user:${MEMBER}`, object: 'tenant:tenant_dev' })
    expect((tuples ?? []).length, 'no tuple on the other tenant').toBe(0)
    const [prov] = await admin<{ id: string }[]>`SELECT id FROM role_assignments WHERE resource_id = 'tenant_dev'`
    expect(prov, 'no provenance row either').toBeUndefined()
  })

  // The 403 carries a `code` (the serializer drops a bare `reason`), and /me/capabilities lets the
  // UI hide the control.
  it('the space-creation 403 carries a code and /me/capabilities agrees', async () => {
    await deleteTuples(fgaClient, [wildcard()]).catch(() => {})
    try {
      const err = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: MEMBER, plan: tenant.plan, name: 'tcroles-denied' })
        .then(() => null, (e: { statusCode?: number; code?: string }) => e)
      expect(err?.statusCode).toBe(403)
      expect(err?.code, 'refusal carries a code').toBe('space_creator')
      expect(await canCreate(MEMBER), 'capability check agrees').toBe(false)

      // Check against Fastify's real error serializer. The route can't produce this over HTTP here
      // because the dev bearer is always this tenant's admin.
      const probe = Fastify()
      probe.get('/probe', async () => { throw Object.assign(new Error('space creation is restricted'), { statusCode: 403, code: 'space_creator', reason: 'space_creator' }) })
      const wire = await probe.inject({ method: 'GET', url: '/probe' })
      expect(wire.statusCode).toBe(403)
      expect((wire.json() as { code?: string; reason?: string }).code, 'code is serialized').toBe('space_creator')
      expect((wire.json() as { reason?: string }).reason, '`reason` is dropped').toBeUndefined()
      await probe.close()

      // The refused case, through the resolver the route calls.
      expect((await resolveCapabilities(fgaClient, { subject: MEMBER, tenantId: tenant.id })).canCreateSpaces,
        'a member without the capability is told so').toBe(false)

      // dev-user is admin, so still true through `or admin`.
      const caps = await app.inject({ method: 'GET', url: '/me/capabilities', headers: H })
      expect(caps.statusCode).toBe(200)
      expect((caps.json() as { canCreateSpaces: boolean }).canCreateSpaces).toBe(true)
    } finally {
      await writeTuples(fgaClient, [wildcard()]).catch(() => {})
    }
    expect(await canCreate(MEMBER), 'restored with the grant').toBe(true)
  })
})
