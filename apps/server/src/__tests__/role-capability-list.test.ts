import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check } from '@wikistead/authz'
import { createSpace, deleteSpace, grantSpaceAccess } from '../routes/spaces.js'
import { assignRoleInTx } from '../routes/roles.js'
import { createPage, deletePage, publishPage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const OWNER = 'dev-user'

let app: FastifyInstance
let db: TenantDb
let spaceId = ''
let pageId = ''

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: `capslist-${STAMP}` })).id
  pageId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER, title: `capslist-${STAMP}` })).id
  await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
}, 180_000)

afterAll(async () => {
  await admin`DELETE FROM role_assignments WHERE resource_id = ${spaceId}`.catch(() => {})
  await deletePage(db, fgaClient, app.searchDriver, { pageId, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 180_000)

/** Confer capabilities through a custom role, which writes the same tuples as a direct grant. */
async function conferByRole(principal: string, caps: string[]): Promise<void> {
  const roleId = randomUUID()
  await db.sql`INSERT INTO roles (id, tenant_id, name, capabilities, scope)
               VALUES (${roleId}, ${TENANT}, ${`capslist-${caps.join('-')}-${roleId.slice(0, 8)}-${STAMP}`}, ${caps}, 'resource')`
  await assignRoleInTx(db, fgaClient, app.searchDriver, {
    tenant: { id: TENANT, plan: 'business' }, roleId, capabilities: caps as never,
    resourceType: 'space', resourceId: spaceId, principal, actorSub: OWNER,
  })
}

describe('the built-in table matches the store', () => {
  // Page verbs cannot see a space-only check, so test the space type directly.
  it('access-manager manages the roster only', async () => {
    // Conferred through a custom role, since no built-in grant names this verb.
    const sub = `user:capslist-am-${STAMP}`
    await conferByRole(sub, ['manageAccess'])
    expect(await check(fgaClient, sub, 'manageAccess', { type: 'space', id: spaceId }), 'holds the verb').toBe(true)
    expect(await check(fgaClient, sub, 'view', { type: 'space', id: spaceId }), 'sees the space (the viewer arm)').toBe(true)
    expect(await check(fgaClient, sub, 'manage', { type: 'space', id: spaceId }), 'does not hold the space').toBe(false)
    expect(await check(fgaClient, sub, 'edit', { type: 'space', id: spaceId }), 'does not edit').toBe(false)
    expect(await check(fgaClient, sub, 'moderate', { type: 'space', id: spaceId }), 'does not moderate').toBe(false)
    // A manager holds the verb through `or manager`.
    expect(await check(fgaClient, `user:${OWNER}`, 'manageAccess', { type: 'space', id: spaceId }), 'a manager passes the new gate').toBe(true)
  }, 180_000)

  it('a bare edit grant does not include comment', async () => {
    // Older grants show the editor badge without comment, so the client uses the row's own
    // capabilities. The badge name would mislead.
    const sub = `user:capslist-bare-${STAMP}`
    await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: sub, capability: 'edit', plan: 'business' })
    expect(await check(fgaClient, sub, 'edit', { type: 'page', id: pageId })).toBe(true)
    expect(await check(fgaClient, sub, 'comment', { type: 'page', id: pageId }), 'a bare edit grant grants exactly edit').toBe(false)
  }, 180_000)
})
