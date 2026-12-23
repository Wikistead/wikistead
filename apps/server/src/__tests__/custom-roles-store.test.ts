import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { registerEntitlementsResolver, resetEntitlementsResolver, UNLIMITED } from '@wikistead/entitlements'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import { buildApp } from '../app.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { memberTuples, ensureMembers } from './helpers/membership.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }

let app: FastifyInstance
let tenant: Tenant

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  resetEntitlementsResolver()
  // Delete only this file's roles, since other suites share `tenant_dev`. Assignments cascade.
  await admin`DELETE FROM role_assignments WHERE tenant_id = ${tenant.id} AND role_id IN (SELECT id FROM roles WHERE tenant_id = ${tenant.id} AND name LIKE 'crstore%')`
  await admin`DELETE FROM roles WHERE tenant_id = ${tenant.id} AND name LIKE 'crstore%'`
  await app?.close()
  await pool.end()
  await admin.end()
}, 60_000)

describe('custom-role store', () => {
  it('with customRoles off, define/edit are refused and the list still works', async () => {
    registerEntitlementsResolver(() => ({ ...UNLIMITED, customRoles: false }))
    try {
      const post = await app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: { name: 'crstore-nope', capabilities: ['delete'] } })
      expect(post.statusCode).toBe(403)
      expect(post.body).toContain('customRoles_not_entitled')
      // Plan gating applies only to adding capability.
      const [{ id: roleId }] = await admin<[{ id: string }]>`
        INSERT INTO roles (id, tenant_id, name, capabilities, scope)
        VALUES (${`crstore-down-${Date.now()}`}, ${tenant.id}, 'crstore-down', ARRAY['view','comment']::text[], 'resource') RETURNING id`
      const add = await app.inject({ method: 'PUT', url: `/admin/roles/${roleId}`, headers: H, payload: { name: 'crstore-down', capabilities: ['view', 'comment', 'edit'] } })
      expect(add.statusCode, 'adding a capability is defining').toBe(403)
      const rename = await app.inject({ method: 'PUT', url: `/admin/roles/${roleId}`, headers: H, payload: { name: 'crstore-down2', capabilities: ['view'] } })
      expect(rename.statusCode, 'renaming is defining').toBe(403)
      const move = await app.inject({ method: 'DELETE', url: `/admin/roles/${roleId}?moveTo=${roleId}`, headers: H })
      expect(move.statusCode, 'moving holders assigns another role').toBe(403)
      const remove = await app.inject({ method: 'PUT', url: `/admin/roles/${roleId}`, headers: H, payload: { name: 'crstore-down', capabilities: ['view'] } })
      expect(remove.statusCode, 'removing a capability is allowed on every plan').toBe(200)
      const del = await app.inject({ method: 'DELETE', url: `/admin/roles/${roleId}?holders=remove`, headers: H })
      expect(del.statusCode, 'deleting a role is allowed on every plan').toBe(204)
      // Listing built-ins is free on every plan.
      const list = await app.inject({ method: 'GET', url: '/admin/roles', headers: H })
      expect(list.statusCode).toBe(200)
      expect((list.json() as { builtIn: { name: string }[] }).builtIn.map((r) => r.name)).toContain('manager')
    } finally {
      resetEntitlementsResolver()
    }
  })

  it('a non-admin gets 403 on every route', async () => {
    // dev-user is a member of acme but not its admin (a non-member would be refused earlier).
    await ensureMembers('tenant_acme', ['dev-user'])
    const AH = { host: 'acme.localhost', authorization: 'Bearer dev-token' }
    for (const [method, url] of [['GET', '/admin/roles'], ['POST', '/admin/roles'], ['DELETE', '/admin/roles/x']] as const) {
      const r = await app.inject({ method, url, headers: AH, ...(method === 'POST' ? { payload: { name: 'n', capabilities: ['view'] } } : {}) })
      expect(r.statusCode, `${method} ${url}`).toBe(403)
      expect(r.body, `${method} ${url}`).not.toContain('builtIn')
    }
    await deleteTuples(fgaClient, memberTuples('tenant_acme', ['dev-user'])).catch(() => {})
  })

  it('rejects reserved names, unknown capabilities, empty and duplicate roles', async () => {
    const bad = async (payload: unknown, contains: string) => {
      const r = await app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: payload as Record<string, unknown> })
      expect(r.statusCode, contains).toBe(400)
      expect(r.body, contains).toContain(contains)
    }
    await bad({ name: 'manager', capabilities: ['view'] }, 'built-in')
    await bad({ name: 'Viewer', capabilities: ['view'] }, 'built-in') // case-insensitive reservation
    await bad({ name: 'crstore-a', capabilities: ['teleport'] }, 'unknown capability')
    await bad({ name: 'crstore-a', capabilities: ['manage'] }, 'unknown capability') // manage is not assignable
    await bad({ name: 'crstore-a', capabilities: [] }, 'capabilities')
    await bad({ name: '', capabilities: ['view'] }, 'name')

    const ok = await app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: { name: 'crstore-recycler', capabilities: ['delete', 'view'] } })
    expect(ok.statusCode).toBe(201)
    const dup = await app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: { name: 'crstore-recycler', capabilities: ['view'] } })
    expect(dup.statusCode).toBe(409)

    // The list is paged, so look the role up with a cursor just before its name.
    const list = (await app.inject({
      method: 'GET', url: `/admin/roles?cursor=${encodeURIComponent('crstore-recycle')}&limit=5`, headers: H,
    })).json() as { custom: { id: string; name: string; capabilities: string[] }[] }
    const mine = list.custom.find((r) => r.name === 'crstore-recycler')!
    expect(mine, 'created role not found').toBeDefined()
    expect(mine.capabilities.sort()).toEqual(['delete', 'view'])

    // rename + capability edit round-trips
    const put = await app.inject({ method: 'PUT', url: `/admin/roles/${mine.id}`, headers: H, payload: { name: 'crstore-recycler2', capabilities: ['delete'] } })
    expect(put.statusCode).toBe(200)
    const del = await app.inject({ method: 'DELETE', url: `/admin/roles/${mine.id}`, headers: H })
    expect(del.statusCode).toBe(204)
  })

  it("a role is invisible through another tenant's handle", async () => {
    const create = await app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: { name: 'crstore-rls', capabilities: ['comment'] } })
    expect(create.statusCode).toBe(201)
    const acme = (await new TenantRegistry(pool).findBySlug('acme'))!
    const acmeDb = await acquireTenantDb(acme)
    try {
      const rows = await acmeDb.sql<{ name: string }[]>`SELECT name FROM roles`
      expect(rows.some((r) => r.name === 'crstore-rls'), 'dev role must not leak into the acme handle').toBe(false)
    } finally {
      await acmeDb.release()
    }
  })

  it('deleting a role with assignments is refused with 409', async () => {
    const create = await app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: { name: 'crstore-live', capabilities: ['share'] } })
    const { id } = create.json() as { id: string }
    await admin`INSERT INTO role_assignments (id, tenant_id, role_id, resource_type, resource_id, principal)
                VALUES ('crstore-asg', ${tenant.id}, ${id}, 'page', 'crstore-page', 'user:crstore-bob')`
    try {
      const del = await app.inject({ method: 'DELETE', url: `/admin/roles/${id}`, headers: H })
      expect(del.statusCode).toBe(409)
      expect(del.body).toContain('unassign')
    } finally {
      await admin`DELETE FROM role_assignments WHERE id = 'crstore-asg'`
      await app.inject({ method: 'DELETE', url: `/admin/roles/${id}`, headers: H })
    }
  })
})
