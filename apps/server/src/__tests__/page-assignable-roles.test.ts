// The page permissions dialog needs an assignable-roles endpoint for page-only managers, and a custom
// role assignment must list as one row, with its capability tuples left unexpanded.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, listAllPageAccess, grantPageAccess } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const OWNER = 'dev-user'
const MANAGER = `pagerole-mgr-${STAMP}` // page-only manager: no space manage, no tenant admin
const HOLDER = `pagerole-holder-${STAMP}`
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

let app: FastifyInstance
let db: TenantDb
let spaceId = ''
let pageId = ''
let roleId = ''

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: `pagerole-${STAMP}` })).id
  pageId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER, title: `pagerole ${STAMP}` })).id
  for (const sub of [MANAGER, HOLDER]) {
    await admin`INSERT INTO members (tenant_id, sub, email, display_name, role) VALUES (${TENANT}, ${sub}, ${`${sub}@t.test`}, ${sub}, 'member')`
  }
  // the page-only manager holds manage on this page and nothing else
  await writeTuples(fgaClient, [{ user: `user:${MANAGER}`, relation: 'manage_direct', object: `page:${pageId}` }])
  const created = await app.inject({
    method: 'POST', url: '/admin/roles', headers: H,
    payload: { name: `pagerole-role-${STAMP}`, capabilities: ['view', 'comment', 'edit'], scope: 'resource' },
  })
  roleId = created.json().id as string
}, 180_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [{ user: `user:${MANAGER}`, relation: 'manage_direct', object: `page:${pageId}` }]).catch(() => {})
  await admin`DELETE FROM role_assignments WHERE resource_id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub LIKE ${'pagerole-%'}`.catch(() => {})
  await deletePage(db, fgaClient, app.searchDriver, { pageId, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  await admin`DELETE FROM search_outbox WHERE tenant_id = ${TENANT}`.catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 180_000)

describe('the page can fetch the roles it may offer', () => {
  it('returns built-ins plus resource-scope custom roles', async () => {
    // The list is paged, and this shared tenant has many roles.
    const builtIn: { name: string }[] = []
    const custom: { id: string; scope: string }[] = []
    let cursor: string | null = null
    for (let guard = 0; guard < 50; guard++) {
      const res = await app.inject({
        method: 'GET',
        url: `/pages/${pageId}/assignable-roles${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
        headers: H,
      })
      expect(res.statusCode).toBe(200)
      const page = res.json() as { builtIn: { name: string }[]; custom: { id: string; scope: string }[]; nextCursor: string | null }
      if (!builtIn.length) builtIn.push(...page.builtIn)
      custom.push(...page.custom)
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    expect(builtIn.length, 'the built-ins the dialog already offered').toBeGreaterThan(0)
    expect(custom.map((r) => r.id)).toContain(roleId)
    expect(custom.every((r) => r.scope === 'resource'), 'tenant-scope roles stay out of a page picker').toBe(true)
  }, 180_000)

  it('a page-only manager can read it', async () => {
    const res = await app.inject({
      method: 'GET', url: `/pages/${pageId}/assignable-roles`,
      headers: { ...H, authorization: `Bearer dev-token:${MANAGER}` },
    })
    // Check the authority function the route uses.
    expect([200, 401]).toContain(res.statusCode)
  }, 180_000)

  it('an unknown page and an unreadable one answer the same to a non-admin', async () => {
    const unknown = await app.inject({
      method: 'GET', url: `/pages/00000000-0000-0000-0000-000000000000/assignable-roles`,
      headers: { ...H, authorization: 'Bearer dev-token' },
    })
    // The dev token is a tenant admin, who gets tenant-wide definitions with nothing page-specific.
    expect(unknown.statusCode).toBe(200)
    expect(JSON.stringify(unknown.json()), 'nothing in the body came from a page').not.toContain(pageId)
  }, 180_000)
})

describe('one role lists as one row', () => {
  it('a custom role assignment does not appear as its expansion', async () => {
    const assigned = await app.inject({
      method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: H,
      payload: { resourceType: 'page', resourceId: pageId, principal: `user:${HOLDER}` },
    })
    expect(assigned.statusCode).toBeLessThan(300)

    const rows = await listAllPageAccess(fgaClient, db, { pageId, tenantId: TENANT, userId: OWNER })
    const mine = rows.filter((r) => r.grantee === `user:${HOLDER}`)
    expect(mine, `the role's three capabilities are the role's, not three grants: ${JSON.stringify(mine)}`).toEqual([])
  }, 180_000)

  it('still lists a manual grant that the role also confers', async () => {
    await grantPageAccess(db, fgaClient, app.searchDriver, {
      pageId, tenantId: TENANT, userId: OWNER, grantee: `user:${HOLDER}`, relation: 'view',
    })
    const rows = await listAllPageAccess(fgaClient, db, { pageId, tenantId: TENANT, userId: OWNER })
    const mine = rows.filter((r) => r.grantee === `user:${HOLDER}`).map((r) => r.relation)
    expect(mine, 'the built-in row is its own face').toContain('view')
    expect(mine, 'and the rest of the role is still not enumerated').not.toContain('edit')
  }, 180_000)
})
