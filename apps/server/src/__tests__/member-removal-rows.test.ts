import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { sweepMemberDirectGrants } from '../routes/members.js'
import { buildApp } from '../app.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const OTHER = 'tenant_acme' // ships in the fixture, used to check that the sweep stays within its tenant
const STAMP = Date.now().toString(36)
const SUB = `rmrows-${STAMP}`
const USER = `user:${SUB}`
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb
const spaceId = `rmrows-space-${STAMP}`
const pageId = `rmrows-page-${STAMP}`
const roleId = `rmrows-role-${STAMP}`

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  await seatMembers(admin, TENANT, [SUB])
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${spaceId}, ${TENANT}, 'rmrows') ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title) VALUES (${pageId}, ${TENANT}, ${spaceId}, 'rmrows') ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${roleId}, ${TENANT}, ${roleId}, ARRAY['view']::text[], 'resource') ON CONFLICT (id) DO NOTHING`
  await writeTuples(fgaClient, [{ user: `tenant:${TENANT}`, relation: 'tenant', object: `space:${spaceId}` }]).catch(() => {})
}, 180_000)

afterAll(async () => {
  await admin`DELETE FROM role_assignments WHERE principal = ${USER}`.catch(() => {})
  await admin`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
  await admin`DELETE FROM search_outbox WHERE page_id = ${pageId}`.catch(() => {})
  await unseatMembers(admin, TENANT, [SUB]).catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 180_000)

/** Every row this principal holds, by scope. */
const rowsFor = async (principal: string, tenantId = TENANT): Promise<string[]> =>
  (await admin<{ resource_type: string }[]>`
    SELECT resource_type FROM role_assignments WHERE principal = ${principal} AND tenant_id = ${tenantId}
    ORDER BY resource_type`).map((r) => r.resource_type)

const addRow = (resourceType: string, resourceId: string, principal = USER, tenantId = TENANT, origin = 'manual') =>
  admin`INSERT INTO role_assignments (id, tenant_id, role_id, resource_type, resource_id, principal, origin)
        VALUES (${`${resourceType}-${resourceId}-${principal}`.slice(0, 60)}, ${tenantId}, ${roleId}, ${resourceType}, ${resourceId}, ${principal}, ${origin})
        ON CONFLICT DO NOTHING`

describe('a removed member leaves no assignment row behind', () => {
  it('sweeps every scope, including a row whose tuple is already gone', async () => {
    // rows on all three scopes in use today…
    await addRow('tenant', TENANT)
    await addRow('space', spaceId)
    // One row has no tuple, so the sweep cannot derive its deletes from tuples.
    await addRow('page', pageId)
    // Machine-owned rows go too, since nothing will revisit a removed principal.
    await addRow('space', `${spaceId}-mapped`, USER, TENANT, 'mapping')
    // The same sub in another tenant must survive.
    await admin`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${`${roleId}-o`}, ${OTHER}, ${`${roleId}-o`}, ARRAY['view']::text[], 'resource') ON CONFLICT (id) DO NOTHING`
    await admin`INSERT INTO role_assignments (id, tenant_id, role_id, resource_type, resource_id, principal, origin)
                VALUES (${`o-${STAMP}`}, ${OTHER}, ${`${roleId}-o`}, 'tenant', ${OTHER}, ${USER}, 'manual') ON CONFLICT DO NOTHING`

    const before = await rowsFor(USER)
    // Check that the rows span several scopes.
    expect(new Set(before).size, `the fixture must span scopes :: ${JSON.stringify(before)}`).toBeGreaterThanOrEqual(3)

    // One real grant for the tuple half of the sweep.
    await writeTuples(fgaClient, [{ user: USER, relation: 'viewer', object: `space:${spaceId}` }]).catch(() => {})

    await sweepMemberDirectGrants(db, fgaClient, app.searchDriver, { tenantId: TENANT, sub: SUB })

    expect(await rowsFor(USER), 'rows survived the member they were made for').toEqual([])
    expect(await rowsFor(USER, OTHER), "the other tenant's row was taken too").toEqual(['tenant'])
    // The tuples are gone too.
    const stillGranted = (await fgaClient.check({ user: USER, relation: 'viewer', object: `space:${spaceId}` })).allowed
    expect(stillGranted, 'a tuple survived').not.toBe(true)

    await admin`DELETE FROM role_assignments WHERE principal = ${USER}`.catch(() => {})
    await admin`DELETE FROM roles WHERE id = ${`${roleId}-o`}`.catch(() => {})
    await deleteTuples(fgaClient, [{ user: USER, relation: 'viewer', object: `space:${spaceId}` }]).catch(() => {})
  }, 180_000)
})
