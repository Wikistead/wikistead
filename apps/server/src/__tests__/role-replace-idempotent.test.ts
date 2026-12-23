// Replacing a principal's role must be idempotent and never leave both roles. A grant holding only
// half of an expansion pair must not make the revoke fail on a missing tuple.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { createSpace, deleteSpace, grantSpaceAccess, listAllSpaceAccess } from '../routes/spaces.js'
import { assignRoleInTx } from '../routes/roles.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb
let spaceId: string
let roleId: string

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(T))
  spaceId = (await createSpace(db, fgaClient, { tenantId: T, userId: OWNER, plan: 'business', name: `rolereplace-${STAMP}` })).id
  roleId = `rolereplace-role-${STAMP}`
  await admin`SELECT set_config('app.tenant_id', ${T}, false)`
  await admin`INSERT INTO roles (id, tenant_id, name, capabilities, scope)
              VALUES (${roleId}, ${T}, ${`rolereplace-${STAMP}`}, ARRAY['view','edit'], 'resource')`
}, 120_000)

afterAll(async () => {
  await admin`DELETE FROM role_assignments WHERE resource_type = 'space' AND resource_id = ${spaceId}`.catch(() => {})
  await admin`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: T, spaceId, userId: OWNER }).catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 60_000)

/** The principal's roster rows and assignment rows, read separately. */
async function realState(principal: string) {
  const roster = await listAllSpaceAccess(fgaClient, db, { spaceId, tenantId: T, userId: OWNER })
  const rows = await db.sql<{ id: string }[]>`
    SELECT id FROM role_assignments WHERE resource_type = 'space' AND resource_id = ${spaceId} AND principal = ${principal}`
  return { rosterCaps: roster.filter((g) => g.grantee === principal).map((g) => g.capability).sort(), rows: rows.length }
}

describe('role replacement', () => {
  it('replaces a grant holding half an expansion pair', async () => {
    const principal = `user:rolereplace-half-${STAMP}`
    await assignRoleInTx(db, fgaClient, app.searchDriver, {
      tenant: { id: T, plan: 'business' }, roleId, capabilities: ['view', 'edit'] as never[],
      resourceType: 'space', resourceId: spaceId, principal, actorSub: OWNER,
    })
    // A `view` grant normally writes viewer and viewer_member, and only one is present.
    await deleteTuples(fgaClient, [{ user: principal, relation: 'viewer_member', object: `space:${spaceId}` }])

    // Replace the custom role with a built-in.
    await expect(
      grantSpaceAccess(db, fgaClient, app.searchDriver, {
        spaceId, tenantId: T, userId: OWNER, grantee: principal, capability: 'edit', plan: 'business', replace: true,
      }),
      'replacing must not fail on a tuple that was already gone',
    ).resolves.toBeUndefined()

    const after = await realState(principal)
    expect(after.rows, 'exactly one assignment row remains').toBe(1)
    expect(after.rosterCaps, 'the roster shows only the new role').toEqual(['edit'])
    expect(await check(fgaClient, principal, 'edit', { type: 'space', id: spaceId }), 'the new role works').toBe(true)
  }, 120_000)

  it('running the replacement twice gives the same result', async () => {
    const principal = `user:rolereplace-twice-${STAMP}`
    await grantSpaceAccess(db, fgaClient, app.searchDriver, {
      spaceId, tenantId: T, userId: OWNER, grantee: principal, capability: 'view', plan: 'business',
    })
    for (const round of [1, 2]) {
      await expect(
        grantSpaceAccess(db, fgaClient, app.searchDriver, {
          spaceId, tenantId: T, userId: OWNER, grantee: principal, capability: 'edit', plan: 'business', replace: true,
        }),
        `round ${round}: a repeated replacement must not answer an error`,
      ).resolves.toBeUndefined()
    }
    const after = await realState(principal)
    expect(after.rows).toBe(1)
    expect(after.rosterCaps).toEqual(['edit'])
  }, 120_000)
})
