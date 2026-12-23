// Gates for a principal holding only `manageAccess`. The roster routes are allowed. Rename, delete and
// anything granting or removing admin-class capabilities are refused.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import {
  createSpace, deleteSpace, grantSpaceAccess, revokeSpaceAccess, listAllSpaceAccess, listTenantGroups, listMemberCandidates,
  spaceCallMovesAdminClass,
} from '../routes/spaces.js'
import { assignRoleInTx } from '../routes/roles.js'
import { spaceGrantTuplesFor } from '../space-grant-expansion.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)
const AM = `accessmgr-holder-${STAMP}` // holds only manageAccess
const PLAIN = `accessmgr-plain-${STAMP}` // a member with nothing
const TARGET = `accessmgr-target-${STAMP}` // the grantee the holder operates on
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb
let spaceId: string
const cleanup: { user: string; relation: string; object: string }[] = []

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(T))
  spaceId = (await createSpace(db, fgaClient, { tenantId: T, userId: OWNER, plan: 'free', name: `accessmgr-${STAMP}` })).id
  // The verb is granted through a custom role, since the built-in route does not offer it. The
  // ceiling reads only the caller's relations.
  const roleId = randomUUID()
  await db.sql`INSERT INTO roles (id, tenant_id, name, capabilities, scope)
               VALUES (${roleId}, ${T}, ${`accessmgr-verb-${STAMP}`}, ARRAY['manageAccess']::text[], 'resource')`
  await assignRoleInTx(db, fgaClient, app.searchDriver, {
    tenant: { id: T, plan: 'business' }, roleId, capabilities: ['manageAccess'],
    resourceType: 'space', resourceId: spaceId, principal: `user:${AM}`, actorSub: OWNER,
  })
  cleanup.push(...spaceGrantTuplesFor(`user:${AM}`, 'manageAccess', spaceId))
}, 120_000)

afterAll(async () => {
  await deleteTuples(fgaClient, cleanup).catch(() => {})
  await admin`DELETE FROM role_assignments WHERE resource_type = 'space' AND resource_id = ${spaceId}`.catch(() => {})
  await admin`DELETE FROM roles WHERE name LIKE ${'accessmgr-%'}`.catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: T, spaceId, userId: OWNER }).catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 60_000)

const expect403 = async (p: Promise<unknown>, label: string) => {
  await expect(p, label).rejects.toMatchObject({ statusCode: 403 })
}

describe('(a) roster routes accept manageAccess', () => {
  it('grants view/edit, reads the roster, completes from the pickers, revokes what it granted', async () => {
    await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T, userId: AM, grantee: `user:${TARGET}`, capability: 'view', plan: 'free' })
    expect(await check(fgaClient, `user:${TARGET}`, 'view', { type: 'space', id: spaceId }), 'grant should be written').toBe(true)
    const roster = await listAllSpaceAccess(fgaClient, db, { spaceId, tenantId: T, userId: AM })
    expect(roster.some((r) => r.grantee === `user:${TARGET}` && r.capability === 'view'), 'the roster is readable').toBe(true)
    // the owner's manager row is listed but not revocable by this caller
    const ownerRow = roster.find((r) => r.grantee === `user:${OWNER}` && r.capability === 'manage')
    expect(ownerRow?.revocable, 'manager row should not be revocable').toBe(false)
    expect(roster.find((r) => r.grantee === `user:${TARGET}`)?.revocable, 'the view row says it can').toBe(true)
    await expect(listTenantGroups(db, fgaClient, { spaceId, userId: AM }), 'group completion opens').resolves.toBeDefined()
    await expect(listMemberCandidates(db, fgaClient, { spaceId, userId: AM, q: 'accessmgr' }), 'member search opens').resolves.toBeDefined()
    await revokeSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T, userId: AM, grantee: `user:${TARGET}`, capability: 'view', plan: 'free' })
    expect(await check(fgaClient, `user:${TARGET}`, 'view', { type: 'space', id: spaceId }), 'grant should be revoked').toBe(false)
  }, 120_000)
})

describe('(b) routes that require manage', () => {
  it('refuse rename and delete with 403', async () => {
    const { updateSpace } = await import('../routes/spaces.js')
    await expect403(updateSpace(db, fgaClient, { spaceId, userId: AM, name: 'nope', driver: app.searchDriver }), 'rename stays manage')
    await expect403(deleteSpace(db, fgaClient, app.searchDriver, { tenantId: T, spaceId, userId: AM }), 'space delete stays manage')
  }, 60_000)
})

describe('(c) admin-class capabilities require manage on both routes', () => {
  // The built-in route refuses `manageAccess` to everyone (400, unknown to its vocabulary), and the ceiling
  // refuses other admin-class grants (403). The codes are checked separately so the ceiling cannot be
  // hidden behind a vocabulary error.
  it.each(['manage', 'moderate'] as const)('the built-in ceiling refuses granting %s', async (cap) => {
    await expect403(
      grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T, userId: AM, grantee: `user:${TARGET}`, capability: cap, plan: 'free' }),
      `the roster verb cannot hand out ${cap}`,
    )
    expect(await check(fgaClient, `user:${TARGET}`, cap, { type: 'space', id: spaceId }), 'nothing should be written').toBe(false)
  }, 60_000)

  it('the built-in route refuses manageAccess even to the owner', async () => {
    for (const caller of [AM, OWNER]) {
      await expect(
        grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T, userId: caller, grantee: `user:${TARGET}`, capability: 'manageAccess', plan: 'free' }),
        'a paid composition is not handed out by the free route, however strong the caller',
      ).rejects.toMatchObject({ statusCode: 400 })
    }
    expect(await check(fgaClient, `user:${TARGET}`, 'manageAccess', { type: 'space', id: spaceId }), 'nothing should be written').toBe(false)
  }, 60_000)

  it('the roles route refuses delegating manageAccess to its holder', async () => {
    const { requireAssignmentAuthority } = await import('./../routes/roles.js')
    await expect403(
      requireAssignmentAuthority(app.fga, { sub: AM, tenantId: T, resourceType: 'space', resourceId: spaceId, capabilities: ['manageAccess'] }),
      'appointing another holder of the roster verb needs manage; the delegation chain stays recorded',
    )
  }, 60_000)

  it('the roles route refuses a role that bundles an admin-class capability', async () => {
    const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
    const mk = await app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: { name: `accessmgr-share-${STAMP}`, capabilities: ['share'], scope: 'resource' } })
    expect(mk.statusCode).toBe(201)
    const roleId = mk.json().id as string
    const { requireAssignmentAuthority } = await import('./../routes/roles.js')
    await expect403(
      requireAssignmentAuthority(app.fga, { sub: AM, tenantId: T, resourceType: 'space', resourceId: spaceId, capabilities: ['share'] }),
      'a share-bundling role needs manage',
    )
    // a view-only role is allowed for the same caller
    await expect(
      requireAssignmentAuthority(app.fga, { sub: AM, tenantId: T, resourceType: 'space', resourceId: spaceId, capabilities: ['view'] }),
      'a view-only role is the verb’s job',
    ).resolves.toBeUndefined()
    await app.inject({ method: 'DELETE', url: `/admin/roles/${roleId}`, headers: H })
  }, 60_000)
})

// `replace` is refused only when it would remove an admin-class grant the target holds, read from
// the store. Covers refusal, permission, and the owner who has no role_assignments row.
describe('(d) replace that would remove an admin-class grant', () => {
  it('refuses replacing a target with an admin-class grant', async () => {
    // TARGET is a moderator, and `moderate` is in ADMIN_CLASS_ROLE_CAPS.
    const tuples = spaceGrantTuplesFor(`user:${TARGET}`, 'moderate', spaceId)
    await fgaClient.write({ writes: tuples })
    try {
      await expect403(
        grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T, userId: AM, grantee: `user:${TARGET}`, capability: 'view', plan: 'free', replace: true }),
        'replacing a moderator sweeps their moderate mark',
      )
      const { requireAssignmentAuthority } = await import('./../routes/roles.js')
      await expect403(
        requireAssignmentAuthority(app.fga, { sub: AM, tenantId: T, resourceType: 'space', resourceId: spaceId, capabilities: ['view'], replace: true, principal: `user:${TARGET}` }),
        'same rule at the roles door',
      )
    } finally {
      await deleteTuples(fgaClient, tuples).catch(() => {})
    }
  }, 120_000)

  it('allows replacing a target without admin-class grants', async () => {
    const tuples = spaceGrantTuplesFor(`user:${TARGET}`, 'view', spaceId)
    await fgaClient.write({ writes: tuples })
    try {
      await expect(
        grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T, userId: AM, grantee: `user:${TARGET}`, capability: 'edit', plan: 'free', replace: true }),
        'a viewer becomes an editor in one move',
      ).resolves.not.toThrow()
      expect(await check(fgaClient, `user:${TARGET}`, 'edit', { type: 'space', id: spaceId }), 'change should be written').toBe(true)
    } finally {
      await deleteTuples(fgaClient, [...tuples, ...spaceGrantTuplesFor(`user:${TARGET}`, 'edit', spaceId)]).catch(() => {})
    }
  }, 120_000)

  it('refuses when the target\'s grants are unknown', () => {
    // A missing argument must not be read as "holds nothing admin-class". No route reaches this yet,
    // so it is tested as a unit.
    expect(spaceCallMovesAdminClass([], true), 'replace with no answer about the target').toBe(true)
    expect(spaceCallMovesAdminClass([], true, []), 'and an answer of "nothing" is a different thing').toBe(false)
    expect(spaceCallMovesAdminClass(['manage'], false, []), 'naming an admin-class capability still refuses').toBe(true)
  })

  it('refuses replacing the owner, who has no role_assignments row', async () => {
    // `createSpace` writes the creator's `manager` tuple without a role_assignments row, so the check
    // must read the store.
    const rows = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM role_assignments
      WHERE resource_type = 'space' AND resource_id = ${spaceId} AND principal = ${`user:${OWNER}`}`
    expect(rows[0]!.n, 'owner should have no row').toBe(0)
    expect(await check(fgaClient, `user:${OWNER}`, 'manage', { type: 'space', id: spaceId }), 'owner should hold manage').toBe(true)
    await expect403(
      grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T, userId: AM, grantee: `user:${OWNER}`, capability: 'view', plan: 'free', replace: true }),
      'the owner is not a "principal holding nothing admin-class"',
    )
  }, 120_000)
})

describe('a plain member is refused everything', () => {
  it('refuses every route', async () => {
    await expect403(grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T, userId: PLAIN, grantee: `user:${TARGET}`, capability: 'view', plan: 'free' }), 'grant')
    await expect403(listAllSpaceAccess(fgaClient, db, { spaceId, tenantId: T, userId: PLAIN }), 'roster')
    await expect403(listTenantGroups(db, fgaClient, { spaceId, userId: PLAIN }), 'groups')
    await expect403(listMemberCandidates(db, fgaClient, { spaceId, userId: PLAIN, q: 'x' }), 'members')
  }, 60_000)
})
