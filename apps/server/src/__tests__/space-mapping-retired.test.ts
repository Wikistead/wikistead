import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const OWNER = 'dev-user'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

let app: FastifyInstance
let db: TenantDb
let spaceId = ''
let roleId = ''

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: `smr-${STAMP}` })).id
  const created = await app.inject({
    method: 'POST', url: '/admin/roles', headers: H,
    payload: { name: `smr-role-${STAMP}`, capabilities: ['view'], scope: 'resource' },
  })
  roleId = created.json().id as string
}, 120_000)

afterAll(async () => {
  await admin`DELETE FROM role_assignments WHERE resource_id = ${spaceId}`.catch(() => {})
  await admin`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('space mapping routes', () => {
  it('refuses creating a space mapping and points to the replacement', async () => {
    const res = await app.inject({
      method: 'POST', url: '/admin/roles/mappings', headers: H,
      payload: { groupName: `smr-group-${STAMP}`, roleId, resourceType: 'space', resourceId: spaceId },
    })
    expect(res.statusCode, 'should be 410').toBe(410)
    expect(res.json()).toMatchObject({ code: 'mapping_retired' })
    expect(JSON.stringify(res.json()), 'the refusal names the replacement').toMatch(/Members tab/i)
  }, 60_000)

  it('refuses a built-in mapping', async () => {
    // built-ins could only be mapped at space scope
    const res = await app.inject({
      method: 'POST', url: '/admin/roles/mappings', headers: H,
      payload: { groupName: `smr-b-${STAMP}`, builtinCapability: 'edit', resourceType: 'space', resourceId: spaceId },
    })
    expect(res.statusCode).toBeGreaterThanOrEqual(400)
  }, 60_000)

  // The tenant scope is retired too and answers the same 410.
  it('refuses a tenant mapping', async () => {
    const tenantRole = await app.inject({
      method: 'POST', url: '/admin/roles', headers: H,
      payload: { name: `smr-trole-${STAMP}`, capabilities: ['createSpaces'], scope: 'tenant' },
    })
    const tid = tenantRole.json().id as string
    try {
      const res = await app.inject({
        method: 'POST', url: '/admin/roles/mappings', headers: H,
        payload: { groupName: `smr-tg-${STAMP}`, roleId: tid, resourceType: 'tenant', resourceId: TENANT },
      })
      expect(res.statusCode, 'should be 410').toBe(410)
      expect(res.json()).toMatchObject({ code: 'mapping_retired' })
      expect(JSON.stringify(res.json()), 'and it names where a group takes a tenant role now').toMatch(/tenant settings/i)
      const [{ n }] = await admin<[{ n: string }]>`SELECT count(*)::text AS n FROM role_assignments WHERE tenant_id = ${TENANT} AND role_id = ${tid}`
      expect(n, 'nothing should be written').toBe('0')
    } finally {
      await admin`DELETE FROM role_assignments WHERE role_id = ${tid}`.catch(() => {})
      await admin`DELETE FROM roles WHERE id = ${tid}`.catch(() => {})
    }
  }, 60_000)
})

describe('group grants', () => {
  // Remaining mapping behaviour is covered by group grants (here and in group-grant.test.ts) and by
  // role-assign-group.test.ts.
  it('grants edit to a group and revokes it', async () => {
    const { groupGrantee } = await import('../auth/group-sync.js')
    const { checkRelation } = await import('@wikistead/authz')
    const { grantSpaceAccess, revokeSpaceAccess } = await import('../routes/spaces.js')
    const grantee = groupGrantee(TENANT, `smr-editors-${STAMP}`)
    await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee, capability: 'edit' })
    expect(await checkRelation(fgaClient, grantee, 'editor', { type: 'space', id: spaceId })).toBe(true)
    await revokeSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee, capability: 'edit' })
    expect(await checkRelation(fgaClient, grantee, 'editor', { type: 'space', id: spaceId })).toBe(false)
  }, 60_000)
})
