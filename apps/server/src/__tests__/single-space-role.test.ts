import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, writeTuples, deleteTuples } from '@wikistead/authz'
import { createSpace, deleteSpace, grantSpaceAccess, revokeSpaceAccess } from '../routes/spaces.js'
import { createPage, deletePage, publishPage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import { expectLedgerAtLeast } from './helpers/expect-ledger.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const OWNER = 'dev-user'

let app: FastifyInstance
let db: TenantDb
let spaceId = ''
let pageId = ''
let roleId = ''
const subs: string[] = []
// The routes refuse a principal with no members row, so the fixture adds one.
const sub = async (n: string) => {
  const s = `s1r-${n}-${STAMP}`
  subs.push(s)
  await seatMembers(adminPool, TENANT, [s])
  return `user:${s}`
}

const dev = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: `s1r-${STAMP}` })).id
  pageId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER, title: `s1r-${STAMP}` })).id
  await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
  roleId = `s1r-role-${STAMP}`
  await adminPool`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${roleId}, ${TENANT}, ${`s1r-${STAMP}`}, ARRAY['edit']::text[], 'resource')`
}, 120_000)

afterAll(async () => {
  // remove the members the fixture added
  await unseatMembers(adminPool, TENANT, subs)
  await adminPool`DELETE FROM role_assignments WHERE resource_id = ${spaceId}`.catch(() => {})
  await adminPool`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
  await deletePage(db, fgaClient, app.searchDriver, { pageId, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  await adminPool`DELETE FROM search_outbox WHERE tenant_id = ${TENANT}`.catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

const grant = (principal: string, capability: string) =>
  grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: principal, capability, plan: 'business' })
const rowsOf = (principal: string) => adminPool<{ role_id: string | null; builtin_capability: string | null; origin: string }[]>`
  SELECT role_id, builtin_capability, origin FROM role_assignments WHERE resource_type = 'space' AND resource_id = ${spaceId} AND principal = ${principal} ORDER BY builtin_capability`
const canView = (principal: string) => check(fgaClient, principal, 'view', { type: 'page', id: pageId })
const canEdit = (principal: string) => check(fgaClient, principal, 'edit', { type: 'page', id: pageId })

describe('one space role per principal', () => {
  it('replaces a grant with a second grant', async () => {
    const p = await sub('g-g')
    await grant(p, 'view')
    await grant(p, 'edit')
    const rows = await rowsOf(p)
    expect(rows).toEqual([{ role_id: null, builtin_capability: 'edit', origin: 'manual' }])
    expect(await canEdit(p), 'the new role is in force').toBe(true)
    // view still holds through edit. The old row is gone (asserted above).
  }, 120_000)

  it('replaces a grant with a role assignment through the route', async () => {
    const p = await sub('g-a')
    await grant(p, 'view')
    const res = await app.inject({
      method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: dev,
      payload: { resourceType: 'space', resourceId: spaceId, principal: p },
    })
    expect(res.statusCode).toBe(201)
    const rows = await rowsOf(p)
    expect(rows).toEqual([{ role_id: roleId, builtin_capability: null, origin: 'manual' }])
    expect(await canEdit(p), "the role's bundle is in force").toBe(true)
  }, 120_000)

  it('refuses a manual add over a mapping-owned row (409)', async () => {
    const p = await sub('machine')
    await adminPool`INSERT INTO role_assignments (id, tenant_id, role_id, builtin_capability, resource_type, resource_id, principal, owned_capabilities, origin)
      VALUES (${randomUUID()}, ${TENANT}, NULL, 'view', 'space', ${spaceId}, ${p}, ARRAY['view']::text[], 'mapping')`
    await writeTuples(fgaClient, [
      { user: p, relation: 'viewer', object: `space:${spaceId}` },
      { user: p, relation: 'viewer_member', object: `space:${spaceId}` },
    ])
    await expect(grant(p, 'edit')).rejects.toMatchObject({ statusCode: 409 })
    const rows = await rowsOf(p)
    expect(rows).toEqual([{ role_id: null, builtin_capability: 'view', origin: 'mapping' }]) // untouched
    expect(await canView(p), 'the mapping-conferred access is intact').toBe(true)
    await deleteTuples(fgaClient, [
      { user: p, relation: 'viewer', object: `space:${spaceId}` },
      { user: p, relation: 'viewer_member', object: `space:${spaceId}` },
    ]).catch(() => {})
  }, 120_000)

  it('cleans up legacy tuples without a row in the same pass', async () => {
    const p = await sub('rowless')
    // an old-style grant: tuples, no row
    await writeTuples(fgaClient, [
      { user: p, relation: 'viewer', object: `space:${spaceId}` },
      { user: p, relation: 'viewer_member', object: `space:${spaceId}` },
    ])
    expect(await canView(p), 'the legacy grant works before the add').toBe(true)
    await grant(p, 'edit')
    const rows = await rowsOf(p)
    expect(rows).toEqual([{ role_id: null, builtin_capability: 'edit', origin: 'manual' }])
    // the stray viewer tuples are gone, and view now comes only through edit
    const { tuples } = await fgaClient.read({ user: p, object: `space:${spaceId}` })
    const relations = (tuples ?? []).map((t) => t.key?.relation).sort()
    expect(relations).not.toContain('viewer')
    expect(await canEdit(p)).toBe(true)
  }, 120_000)
})

// Adding a weaker role to a manager is refused unless the demotion is confirmed. Once confirmed it
// replaces like any other role. Manage is never removed implicitly.
describe('demoting a manager requires confirmation', () => {
  const holdsManager = async (p: string) => {
    const { tuples } = await fgaClient.read({ user: p, object: `space:${spaceId}` })
    return (tuples ?? []).some((t) => t.key?.relation === 'manager')
  }

  it('refuses a weaker grant to a manager with a row (409)', async () => {
    const p = await sub('mgr-row')
    await grant(p, 'manage')
    await expect(grant(p, 'view')).rejects.toMatchObject({ statusCode: 409, code: 'manager_replacement_requires_confirmation' })
    expect(await rowsOf(p), 'no demotion, and no half-applied new role').toEqual([{ role_id: null, builtin_capability: 'manage', origin: 'manual' }])
    expect(await holdsManager(p)).toBe(true)
  }, 120_000)

  it('refuses a weaker grant to the space creator, who has no row', async () => {
    // The creator holds a manager tuple without a row, so a row-only check would demote them.
    const p = await sub('mgr-rowless')
    await writeTuples(fgaClient, [{ user: p, relation: 'manager', object: `space:${spaceId}` }])
    await expect(grant(p, 'view')).rejects.toMatchObject({ statusCode: 409, code: 'manager_replacement_requires_confirmation' })
    expect(await rowsOf(p)).toEqual([])
    expect(await holdsManager(p), 'the creator still manages their own space').toBe(true)
    await deleteTuples(fgaClient, [{ user: p, relation: 'manager', object: `space:${spaceId}` }]).catch(() => {})
  }, 120_000)

  it('replaces the manager role once confirmed', async () => {
    const p = await sub('mgr-replace')
    await grant(p, 'manage')
    await grantSpaceAccess(db, fgaClient, app.searchDriver, {
      spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capability: 'view', plan: 'business', replace: true,
    })
    expect(await rowsOf(p), 'one principal, one row').toEqual([{ role_id: null, builtin_capability: 'view', origin: 'manual' }])
    expect(await holdsManager(p), 'the demotion reached FGA, not just the table').toBe(false)
    expect(await canView(p), 'and the role they were given actually works').toBe(true)
  }, 120_000)

  // Confirmed demotions of the creator (no row) are audited like any other.
  it('audits a confirmed demotion of a manager without a row', async () => {
    const p = await sub('mgr-audit')
    await writeTuples(fgaClient, [{ user: p, relation: 'manager', object: `space:${spaceId}` }])
    const revoked = async () => Number((await adminPool<{ n: string }[]>`
      SELECT (SELECT count(*) FROM audit_log    WHERE tenant_id = ${TENANT} AND action = 'space.access_revoked' AND target = ${`space:${spaceId}`})
           + (SELECT count(*) FROM audit_outbox WHERE tenant_id = ${TENANT} AND action = 'space.access_revoked' AND target = ${`space:${spaceId}`}) AS n`)[0]!.n)
    const before = await revoked()
    await grantSpaceAccess(db, fgaClient, app.searchDriver, {
      spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capability: 'view', plan: 'business', replace: true,
    })
    // the demotion event when a ledger is configured, and nothing otherwise
    await expectLedgerAtLeast(async () => (await revoked()) - before, 1, 'the strongest change this path makes must leave a trace')
  }, 120_000)

  // the replacement must remove the whole grant
  it('removes viewer_member along with a legacy view grant', async () => {
    const p = await sub('mgr-viewmember')
    // the legacy shape: both tuples of a view grant, no row
    await writeTuples(fgaClient, [
      { user: p, relation: 'viewer', object: `space:${spaceId}` },
      { user: p, relation: 'viewer_member', object: `space:${spaceId}` },
    ])
    await grant(p, 'edit') // replaced with edit
    await revokeSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capability: 'edit', plan: 'business' })
    const { tuples } = await fgaClient.read({ user: p, object: `space:${spaceId}` })
    const rels = (tuples ?? []).map((t) => t.key?.relation)
    expect(rels, 'viewer_member should be removed').not.toContain('viewer_member')
    expect(await check(fgaClient, p, 'view', { type: 'space', id: spaceId }), 'view should be gone').toBe(false)
  }, 120_000)

  it('replaces the creator\'s manager tuple once confirmed', async () => {
    const p = await sub('mgr-rowless-replace')
    await writeTuples(fgaClient, [{ user: p, relation: 'manager', object: `space:${spaceId}` }])
    await grantSpaceAccess(db, fgaClient, app.searchDriver, {
      spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capability: 'view', plan: 'business', replace: true,
    })
    expect(await rowsOf(p)).toEqual([{ role_id: null, builtin_capability: 'view', origin: 'manual' }])
    expect(await holdsManager(p), 'a confirmed demotion also removes the manager leaf').toBe(false)
  }, 120_000)

  it('does not require confirmation to grant manage', async () => {
    const p = await sub('mgr-promote')
    await grant(p, 'view')
    await grant(p, 'manage') // no replace flag, no refusal
    expect(await holdsManager(p)).toBe(true)
  }, 120_000)

  it('applies the same rule to custom roles (409, then confirmed)', async () => {
    const p = await sub('mgr-http')
    await grant(p, 'manage')
    const refused = await app.inject({
      method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: dev,
      payload: { resourceType: 'space', resourceId: spaceId, principal: p },
    })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ code: 'manager_replacement_requires_confirmation' })
    expect(await rowsOf(p)).toEqual([{ role_id: null, builtin_capability: 'manage', origin: 'manual' }])

    const confirmed = await app.inject({
      method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: dev,
      payload: { resourceType: 'space', resourceId: spaceId, principal: p, replace: true },
    })
    expect(confirmed.statusCode).toBe(201)
    expect(await rowsOf(p)).toEqual([{ role_id: roleId, builtin_capability: null, origin: 'manual' }])
    expect(await holdsManager(p)).toBe(false)
  }, 120_000)
})
