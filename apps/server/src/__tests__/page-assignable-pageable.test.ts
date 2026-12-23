// A page only offers roles it can carry: `manageAccess` is a space verb, so roles with it are refused.
// permissions dialog that could only answer 400. The space list keeps offering it (the verb is a
// space verb), and the page refusal carries a code the client can word.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sealCursor } from '../pagination-cursor.js'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const OWNER = 'dev-user'
const P = `pap-${Date.now().toString(36)}`
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

let app: FastifyInstance
let db: TenantDb
let spaceId = ''
let pageId = ''
const ids: Record<string, string> = {}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: P })).id
  pageId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER, title: P })).id
  for (const [key, capabilities] of [['pageable', ['view', 'comment']], ['roster', ['view', 'manageAccess']]] as const) {
    const res = await app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: { name: `${P}-${key}`, capabilities, scope: 'resource' } })
    ids[key] = res.json().id as string
  }
}, 180_000)

afterAll(async () => {
  await admin`DELETE FROM role_assignments WHERE resource_id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM roles WHERE tenant_id = ${TENANT} AND name LIKE ${`${P}-%`}`.catch(() => {})
  await deletePage(db, fgaClient, app.searchDriver, { pageId, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 180_000)

// both roles sort just after this cursor
const listed = async (url: string) =>
  ((await app.inject({ method: 'GET', url: `${url}?cursor=${encodeURIComponent(sealCursor(`${P}-`, TENANT, 'assignable-roles'))}&limit=5`, headers: H })).json() as { custom: { id: string }[] })
    .custom.map((r) => r.id)

describe('a page offers only the roles a page can carry', () => {
  it('offers a role with a space-only verb in the space list but not in the page list', async () => {
    const page = await listed(`/pages/${pageId}/assignable-roles`)
    expect(page).toContain(ids.pageable)
    expect(page).not.toContain(ids.roster)
    const space = await listed(`/spaces/${spaceId}/assignable-roles`)
    expect(space).toEqual(expect.arrayContaining([ids.pageable, ids.roster]))
  })

  it('assigning that role on a page is refused with a specific error code', async () => {
    const res = await app.inject({
      method: 'POST', url: `/admin/roles/${ids.roster}/assignments`, headers: H,
      payload: { resourceType: 'page', resourceId: pageId, principal: `user:${OWNER}` },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('capability_not_assignable_at_scope')
  })
})
