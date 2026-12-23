import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, deleteTuples, writeTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { createSpace, deleteSpace, grantSpaceAccess, revokeSpaceAccess, listAllSpaceAccess } from '../routes/spaces.js'
import { assignRoleInTx } from '../routes/roles.js'
import { spaceGrantTuplesFor } from '../space-grant-expansion.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)
const AM = `rosteroffer-am-${STAMP}` // roster manager only, the caller under test
const PLAIN = `rosteroffer-plain-${STAMP}` // an ordinary viewer
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb
let spaceId: string
let roleId: string
const cleanup: { user: string; relation: string; object: string }[] = []

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(T))
  spaceId = (await createSpace(db, fgaClient, { tenantId: T, userId: OWNER, plan: 'free', name: `rosteroffer-${STAMP}` })).id
  roleId = randomUUID()
  await db.sql`INSERT INTO roles (id, tenant_id, name, capabilities, scope)
               VALUES (${roleId}, ${T}, ${`rosteroffer-verb-${STAMP}`}, ARRAY['manageAccess']::text[], 'resource')`
  await assignRoleInTx(db, fgaClient, app.searchDriver, {
    tenant: { id: T, plan: 'business' }, roleId, capabilities: ['manageAccess'],
    resourceType: 'space', resourceId: spaceId, principal: `user:${AM}`, actorSub: OWNER,
  })
  cleanup.push(...spaceGrantTuplesFor(`user:${AM}`, 'manageAccess', spaceId))
  // The owner also holds a plain `view` row. Written as tuples because the grant route asks for
  // confirmation before replacing a manager.
  const ownerView = spaceGrantTuplesFor(`user:${OWNER}`, 'view', spaceId)
  await writeTuples(fgaClient, ownerView)
  cleanup.push(...ownerView)
  await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T, userId: OWNER, grantee: `user:${PLAIN}`, capability: 'view', plan: 'free' })
  cleanup.push(...spaceGrantTuplesFor(`user:${PLAIN}`, 'view', spaceId))
}, 180_000)

afterAll(async () => {
  await deleteTuples(fgaClient, cleanup).catch(() => {})
  await db.sql`DELETE FROM role_assignments WHERE role_id = ${roleId}`.catch(() => {})
  await db.sql`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: T, spaceId, userId: OWNER }).catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 120_000)

/** Whether the server lets this caller change `grantee`, found by trying it and undoing any change. */
async function serverAllowsRoleChange(caller: string, grantee: string): Promise<boolean> {
  try {
    await grantSpaceAccess(db, fgaClient, app.searchDriver, {
      spaceId, tenantId: T, userId: caller, grantee, capability: 'edit', plan: 'free', replace: true,
    })
    return true
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode === 403) return false
    throw e
  }
}

describe('the roster offers only permitted operations', () => {
  it('offers on every row are a subset of what the caller may do', async () => {
    const roster = await listAllSpaceAccess(fgaClient, db, { spaceId, tenantId: T, userId: AM })
    expect(roster.length, 'the roster has rows').toBeGreaterThan(2)

    // At least one row must be revocable while its principal is not changeable.
    expect(
      roster.some((r) => r.revocable !== false && r.changeable === false),
      'premise: a row that is individually revocable, on a principal whose role is frozen',
    ).toBe(true)

    for (const row of roster) {
      // the two fields the client renders from
      const allowed = await serverAllowsRoleChange(AM, row.grantee)
      expect(
        row.changeable === true,
        `${row.grantee} (${row.capability}): the payload offers a role change the server ${allowed ? 'allows' : 'REFUSES'}`,
      ).toBe(allowed)
      if (allowed) {
        // restore the roster
        await grantSpaceAccess(db, fgaClient, app.searchDriver, {
          spaceId, tenantId: T, userId: OWNER, grantee: row.grantee, capability: row.capability, plan: 'free', replace: true,
        })
      }
    }
  }, 240_000)

  it('a manager is offered everything', async () => {
    // A server that answered "no" everywhere would also satisfy the subset property.
    const roster = await listAllSpaceAccess(fgaClient, db, { spaceId, tenantId: T, userId: OWNER })
    expect(roster.length).toBeGreaterThan(2)
    expect(roster.every((r) => r.changeable === true), 'a manager may change any principal here').toBe(true)
  }, 120_000)

  it('the roster verb changes ordinary but not admin-class principals', async () => {
    // Replacing is refused only when it would remove an admin-class role. Check both outcomes.
    const roster = await listAllSpaceAccess(fgaClient, db, { spaceId, tenantId: T, userId: AM })
    expect(roster.length).toBeGreaterThan(2)
    const frozen = roster.filter((r) => r.changeable === false)
    const movable = roster.filter((r) => r.changeable === true)
    expect(frozen.length, 'some principal is not changeable').toBeGreaterThan(0)
    expect(movable.length, 'some principal is changeable').toBeGreaterThan(0)

    // Adding and revoking still work.
    const fresh = `user:rosteroffer-fresh-${STAMP}`
    await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T, userId: AM, grantee: fresh, capability: 'view', plan: 'free' })
    cleanup.push(...spaceGrantTuplesFor(fresh, 'view', spaceId))
    expect(await check(fgaClient, fresh, 'view', { type: 'space', id: spaceId }), 'the verb adds people').toBe(true)
    await revokeSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T, userId: AM, grantee: fresh, capability: 'view', plan: 'free' })
    expect(await check(fgaClient, fresh, 'view', { type: 'space', id: spaceId }), 'and removes them').toBe(false)

    // createSpace writes the owner's `manager` tuple with no assignment row, so a check built from rows
    // would wrongly treat the owner as changeable.
    const owner = roster.find((r) => r.grantee === `user:${OWNER}` && r.capability === 'view')
    expect(owner, 'the owner has a plain view row').toBeTruthy()
    expect(owner?.revocable, 'that row is revocable').not.toBe(false)
    expect(owner?.changeable, 'their role is not changeable').toBe(false)
  }, 180_000)
})
