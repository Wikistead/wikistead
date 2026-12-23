// Editing a role re-expands every live assignment, so `manage_roles` alone must not escalate anyone.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, isRoleManager, isTenantAdmin, writeTuples, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { assignRoleInTx } from '../routes/roles.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user' // tenant admin + space manager
const STAMP = Date.now().toString(36)
const ATTACKER = `editceil-rolemgr-${STAMP}` // holds only manage_roles (tenant scope)
const VICTIM = `editceil-victim-${STAMP}` // a third party the role is also assigned to
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb
let spaceId: string
let roleId: string
const cleanup: { user: string; relation: string; object: string }[] = []

// The attacker uses a real member session because `dev-token` is always the tenant admin.
let attackerCookie = ''
const ROLE_NAME = `editceil-role-${STAMP}` // the PUT carries the whole definition
const asAttacker = (capabilities: string[]) => app.inject({
  method: 'PUT', url: `/admin/roles/${roleId}`,
  headers: { host: 'dev.localhost', cookie: attackerCookie, 'content-type': 'application/json' },
  payload: { name: ROLE_NAME, capabilities },
})
const asOwner = (capabilities: string[]) => app.inject({
  method: 'PUT', url: `/admin/roles/${roleId}`,
  headers: { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' },
  payload: { name: ROLE_NAME, capabilities },
})

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(T))
  spaceId = (await createSpace(db, fgaClient, { tenantId: T, userId: OWNER, plan: 'business', name: `editceil-${STAMP}` })).id

  // Member rows: sessions and grantees must be tenant members.
  for (const sub of [ATTACKER, VICTIM]) {
    await admin`INSERT INTO members (tenant_id, sub, email, role)
                VALUES (${T}, ${sub}, ${`${sub}@fixture.test`}, 'member')
                ON CONFLICT (tenant_id, sub) DO NOTHING`
  }
  attackerCookie = `${SESSION_COOKIE}=${await createSession(app.valkey, { tenantId: T, sub: ATTACKER })}`

  // Tenant-wide role management, nothing on the space.
  await writeTuples(fgaClient, [
    { user: `user:${ATTACKER}`, relation: 'member', object: `tenant:${T}` },
    { user: `user:${ATTACKER}`, relation: 'manage_roles', object: `tenant:${T}` },
    { user: `user:${VICTIM}`, relation: 'member', object: `tenant:${T}` },
  ])
  cleanup.push(
    { user: `user:${ATTACKER}`, relation: 'member', object: `tenant:${T}` },
    { user: `user:${ATTACKER}`, relation: 'manage_roles', object: `tenant:${T}` },
    { user: `user:${VICTIM}`, relation: 'member', object: `tenant:${T}` },
  )

  // A manager assigned a harmless role to the attacker and to someone else.
  roleId = randomUUID()
  await db.sql`INSERT INTO roles (id, tenant_id, name, capabilities, scope)
               VALUES (${roleId}, ${T}, ${ROLE_NAME}, ARRAY['view']::text[], 'resource')`
  for (const principal of [`user:${ATTACKER}`, `user:${VICTIM}`]) {
    await assignRoleInTx(db, fgaClient, app.searchDriver, {
      tenant: { id: T, plan: 'business' }, roleId, capabilities: ['view'],
      resourceType: 'space', resourceId: spaceId, principal, actorSub: OWNER,
    })
  }
}, 180_000)

afterAll(async () => {
  await deleteTuples(fgaClient, cleanup).catch(() => {})
  await admin`DELETE FROM role_assignments WHERE resource_type = 'space' AND resource_id = ${spaceId}`.catch(() => {})
  await admin`DELETE FROM roles WHERE name LIKE ${'editceil-%'}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${T} AND sub LIKE ${'editceil-%'}`.catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: T, spaceId, userId: OWNER }).catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 60_000)

// These are capability names. An unknown capability throws.
const holds = (sub: string, capability: string) => check(fgaClient, `user:${sub}`, capability as never, { type: 'space', id: spaceId })

describe('editing a role respects the grant ceiling', () => {
  it('the attacker manages roles but not this space', async () => {
    expect(await isRoleManager(fgaClient, ATTACKER, T), 'holds the verb').toBe(true)
    expect(await isTenantAdmin(fgaClient, ATTACKER, T), 'is not a tenant admin').toBe(false)
    expect(await holds(ATTACKER, 'manage'), 'is not a manager of the space').toBe(false)
    expect(await holds(ATTACKER, 'view'), 'holds only what the role gave').toBe(true)
  }, 60_000)

  it('refuses adding `delete` to a role assigned to someone else', async () => {
    const res = await asAttacker(['view', 'delete'])
    expect(res.statusCode, `the edit must be refused: ${res.body}`).toBe(403)
    expect(await holds(VICTIM, 'delete'), 'nothing was written for the third party').toBe(false)
  }, 60_000)

  it('refuses adding admin-class capabilities to your own role', async () => {
    const res = await asAttacker(['view', 'delete', 'manageAccess', 'share', 'settings'])
    expect(res.statusCode, `the edit must be refused: ${res.body}`).toBe(403)
    for (const cap of ['delete', 'manageAccess', 'share', 'settings']) {
      expect(await holds(ATTACKER, cap), `${cap} was not written for the attacker`).toBe(false)
    }
  }, 60_000)

  it('a refused edit changes nothing', async () => {
    const [row] = await db.sql<{ capabilities: string[] }[]>`SELECT capabilities FROM roles WHERE id = ${roleId}`
    expect(row!.capabilities, 'the refused edit changed nothing').toEqual(['view'])
  }, 60_000)

  it('editing follows the same rules as granting', async () => {
    // With the roster verb an ordinary capability can be added, but an admin-class one cannot.
    const rosterRole = randomUUID()
    await db.sql`INSERT INTO roles (id, tenant_id, name, capabilities, scope)
                 VALUES (${rosterRole}, ${T}, ${`editceil-roster-${STAMP}`}, ARRAY['manageAccess']::text[], 'resource')`
    await assignRoleInTx(db, fgaClient, app.searchDriver, {
      tenant: { id: T, plan: 'business' }, roleId: rosterRole, capabilities: ['manageAccess'],
      resourceType: 'space', resourceId: spaceId, principal: `user:${ATTACKER}`, actorSub: OWNER,
    })
    expect(await holds(ATTACKER, 'manageAccess'), 'the caller now runs the roster').toBe(true)

    const ordinary = await asAttacker(['view', 'comment'])
    expect(ordinary.statusCode, `roster verb can add an ordinary capability: ${ordinary.body}`).toBe(200)
    expect(await holds(VICTIM, 'comment'), 'and it was expanded').toBe(true)

    const adminClass = await asAttacker(['view', 'comment', 'share'])
    expect(adminClass.statusCode, 'an admin-class capability still needs manage').toBe(403)
    expect(await holds(ATTACKER, 'share'), 'nothing was written').toBe(false)

    // Restore the starting state.
    expect((await asAttacker(['view'])).statusCode).toBe(200)
  }, 120_000)

  it('a manager can still edit', async () => {
    const res = await asOwner(['view', 'delete'])
    expect(res.statusCode, `the owner is allowed: ${res.body}`).toBe(200)
    expect(await holds(VICTIM, 'delete'), 'the edit expanded').toBe(true)
    const undo = await asOwner(['view'])
    expect(undo.statusCode).toBe(200)
  }, 90_000)
})
