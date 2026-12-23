// Built-in grants and role assignments share a reference count per FGA leaf, so removing one never
// deletes access the other still confers.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, writeTuples, deleteTuples } from '@wikistead/authz'
import { createSpace, deleteSpace, grantSpaceAccess, revokeSpaceAccess } from '../routes/spaces.js'
import { createPage, deletePage, publishPage, grantPageAccess, revokePageAccess } from '../routes/pages.js'
import { assignRoleInTx, unassignRoleInTx } from '../routes/roles.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import { ledgerRows } from './helpers/expect-ledger.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const OWNER = 'dev-user'
const tenant = { id: TENANT, plan: 'business' }

let app: FastifyInstance
let db: TenantDb
let spaceId = ''
let pageId = ''
let roleId = ''
const subs: string[] = []

const sub = (n: string) => { const s = `refc-${n}-${STAMP}`; subs.push(s); return `user:${s}` }

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: `refc-${STAMP}` })).id
  pageId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER, title: `refc-${STAMP}` })).id
  await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
  roleId = `refc-role-${STAMP}`
  await adminPool`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${roleId}, ${TENANT}, ${`refc-${STAMP}`}, ARRAY['view']::text[], 'resource')`
}, 120_000)

afterAll(async () => {
  // Leftover tenant-level tuples on the shared tenant cause flaky failures in other suites.
  await deleteTuples(fgaClient, [
    { user: `user:refc-creator-${STAMP}`, relation: 'member', object: `tenant:${TENANT}` },
    { user: `user:refc-creator-${STAMP}`, relation: 'space_creator', object: `tenant:${TENANT}` },
  ]).catch(() => {})
  await adminPool`DELETE FROM role_assignments WHERE resource_id = ${spaceId}`.catch(() => {})
  await adminPool`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
  await deletePage(db, fgaClient, app.searchDriver, { pageId, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  await adminPool`DELETE FROM search_outbox WHERE tenant_id = ${TENANT}`.catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

const grant = (principal: string, capability: string) =>
  grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: principal, capability, plan: 'business' })
const revoke = (principal: string, capability: string) =>
  revokeSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: principal, capability, plan: 'business' })
const assign = (principal: string) =>
  assignRoleInTx(db, fgaClient, app.searchDriver, {
    tenant, roleId, capabilities: ['view'], resourceType: 'space', resourceId: spaceId, principal, actorSub: OWNER,
  })
const canView = (principal: string) => check(fgaClient, principal, 'view', { type: 'page', id: pageId })

describe('a built-in grant and a role assignment do not delete each other', () => {
  it('revoking the grant leaves the role assignment working', async () => {
    const p = sub('grant-first')
    await grant(p, 'view')
    await assign(p)
    expect(await canView(p), 'both in force').toBe(true)

    await revoke(p, 'view')

    const rows = await adminPool`SELECT id FROM role_assignments WHERE role_id = ${roleId} AND principal = ${p}`
    expect(rows.length, 'the assignment survives').toBe(1)
    expect(await canView(p), 'and still confers view').toBe(true)
  }, 120_000)

  it('a grant after an assignment replaces it and access survives the swap', async () => {
    // A manual add on a space replaces the principal's other manual roles, so the shared leaf must
    // be handed off and kept.
    const p = sub('role-first')
    await assign(p)
    await grant(p, 'view')

    const rows = await adminPool<{ id: string }[]>`SELECT id FROM role_assignments WHERE role_id = ${roleId} AND principal = ${p}`
    expect(rows.length, 'the assignment was replaced by the grant (1 principal = 1 role)').toBe(0)
    expect(await canView(p), 'the grant still confers view').toBe(true)
  }, 120_000)

  it('removes the leaf when the last holder goes', async () => {
    const p = sub('last-one-out')
    await grant(p, 'view')
    await assign(p)
    const [row] = await adminPool<{ id: string }[]>`SELECT id FROM role_assignments WHERE role_id = ${roleId} AND principal = ${p}`
    await unassignRoleInTx(db, fgaClient, app.searchDriver, { tenant, assignmentId: row.id, actorSub: OWNER })
    await revoke(p, 'view')
    expect(await canView(p), 'nothing left').toBe(false)
  }, 120_000)

  it('a grant writes a row, and revoking it takes the row away', async () => {
    const p = sub('has-a-row')
    await grant(p, 'edit')
    const after = await adminPool<{ builtin_capability: string; role_id: string | null }[]>`
      SELECT builtin_capability, role_id FROM role_assignments WHERE resource_id = ${spaceId} AND principal = ${p}`
    expect(after).toEqual([{ builtin_capability: 'edit', role_id: null }])

    await revoke(p, 'edit')
    const gone = await adminPool`SELECT id FROM role_assignments WHERE resource_id = ${spaceId} AND principal = ${p}`
    expect(gone.length, 'the row goes with the grant').toBe(0)
    expect(await check(fgaClient, p, 'edit', { type: 'page', id: pageId }), 'and so does the access').toBe(false)
  }, 120_000)

  it('granting twice is not an error and does not double the row', async () => {
    // Unlike a duplicate role assignment (409), a repeated grant is a harmless no-op.
    const p = sub('twice')
    await grant(p, 'view')
    await grant(p, 'view')
    const rows = await adminPool`SELECT id FROM role_assignments WHERE resource_id = ${spaceId} AND principal = ${p}`
    expect(rows.length).toBe(1)
    expect(await canView(p)).toBe(true)
  }, 120_000)

  it('grants manage as a single superset leaf, not an enumerated bundle', async () => {
    // `manage` is not in ROLE_CAPABILITIES and expansionTuples refuses it for roles. Built-in grants
    // must still resolve it, including space moderate, which no bundle lists.
    const p = sub('boss')
    await grant(p, 'manage')
    expect(await check(fgaClient, p, 'manage', { type: 'space', id: spaceId }), 'space manage').toBe(true)
    expect(await check(fgaClient, p, 'moderate', { type: 'space', id: spaceId }), 'moderate').toBe(true)
    expect(await check(fgaClient, p, 'manage', { type: 'page', id: pageId }), 'page manage_from_space').toBe(true)

    await revoke(p, 'manage')
    expect(await check(fgaClient, p, 'manage', { type: 'space', id: spaceId }), 'revoked').toBe(false)
  }, 120_000)
})

// Ownership is not derived from tuple presence. A rowless tuple (a grant from before migration 086, or the
// creator's `manager` leaf) must be owned by a new grant, or the revoke would report success while the
// access stayed.
describe('a re-granted rowless tuple is still revocable', () => {
  it('revokes a legacy rowless tuple after it is re-granted', async () => {
    const p = sub('rowless')
    // Legacy shape: the tuple exists with no row behind it.
    await writeTuples(fgaClient, [
      { user: p, relation: 'viewer', object: `space:${spaceId}` },
      { user: p, relation: 'viewer_member', object: `space:${spaceId}` },
    ])
    expect(await canView(p), 'the legacy tuple confers view').toBe(true)

    await grant(p, 'view')   // the re-grant must take ownership of the existing tuple
    await revoke(p, 'view')

    expect(await canView(p), 'access is gone').toBe(false)
  }, 120_000)

  it('revokes manage from a space creator after it is granted explicitly', async () => {
    // createSpace writes the creator's `manager` tuple without a row, so new spaces have this shape too.
    const creator = `refc-creator-${STAMP}`
    subs.push(creator)
    // A plain member who may create spaces. An admin manages every space via the tenant link.
    await writeTuples(fgaClient, [
      { user: `user:${creator}`, relation: 'member', object: `tenant:${TENANT}` },
      { user: `user:${creator}`, relation: 'space_creator', object: `tenant:${TENANT}` },
    ]).catch(() => {})
    const s2 = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: creator, plan: 'business', name: `refc2-${STAMP}` })).id
    try {
      expect(await check(fgaClient, `user:${creator}`, 'manage', { type: 'space', id: s2 }), 'creator manages').toBe(true)
      await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId: s2, tenantId: TENANT, userId: OWNER, grantee: `user:${creator}`, capability: 'manage', plan: 'business' })
      await revokeSpaceAccess(db, fgaClient, app.searchDriver, { spaceId: s2, tenantId: TENANT, userId: OWNER, grantee: `user:${creator}`, capability: 'manage', plan: 'business' })
      expect(await check(fgaClient, `user:${creator}`, 'manage', { type: 'space', id: s2 }), 'manage revoked').toBe(false)
    } finally {
      await adminPool`DELETE FROM role_assignments WHERE resource_id = ${s2}`.catch(() => {})
      await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId: s2, userId: OWNER }).catch(() => {})
    }
  }, 120_000)

  it('refuses a rowless revoke while a live assignment still confers access', async () => {
    // The legacy fallback must not delete tuples a role assignment relies on, and must not report
    // success (with audit and webhook) when nothing changed.
    const p = sub('fallback')
    await writeTuples(fgaClient, [
      { user: p, relation: 'viewer', object: `space:${spaceId}` },
      { user: p, relation: 'viewer_member', object: `space:${spaceId}` },
    ])
    await assign(p) // live custom role bundling view
    await expect(revoke(p, 'view'), 'a revoke that changes nothing is refused')
      .rejects.toMatchObject({ statusCode: 409, code: 'still_covered' })
    expect(await canView(p), 'the live assignment still confers view').toBe(true)
  }, 120_000)

  it('a duplicate grant still writes its audit line', async () => {
    // The idempotent early return still audits, so the audit log matches the webhook stream.
    const p = sub('audit-dup')
    await grant(p, 'view')
    const before = (await adminPool<{ n: string }[]>`
      SELECT (SELECT count(*) FROM audit_log    WHERE tenant_id = ${TENANT} AND action = 'space.access_granted' AND target = ${`space:${spaceId}`})
           + (SELECT count(*) FROM audit_outbox WHERE tenant_id = ${TENANT} AND action = 'space.access_granted' AND target = ${`space:${spaceId}`}) AS n`)[0].n
    await grant(p, 'view')
    // Count outbox and log together, since the drain may run in between.
    const after = (await adminPool<{ n: string }[]>`
      SELECT (SELECT count(*) FROM audit_log    WHERE tenant_id = ${TENANT} AND action = 'space.access_granted' AND target = ${`space:${spaceId}`})
           + (SELECT count(*) FROM audit_outbox WHERE tenant_id = ${TENANT} AND action = 'space.access_granted' AND target = ${`space:${spaceId}`}) AS n`)[0].n
    // One event for the duplicate with a ledger registered, none otherwise (no-op).
    expect(Number(after) - Number(before), 'the duplicate grant audited too').toBe(ledgerRows(1))
  }, 120_000)
})

// The same guarantees at page scope.
describe('page grants and page-scope assignments do not delete each other', () => {
  const pGrant = (principal: string, relation: string) =>
    grantPageAccess(db, fgaClient, app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, grantee: principal, relation, plan: 'business' })
  const pRevoke = (principal: string, relation: string) =>
    revokePageAccess(db, fgaClient, app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, grantee: principal, relation, plan: 'business' })
  const pAssign = (principal: string) =>
    assignRoleInTx(db, fgaClient, app.searchDriver, {
      tenant, roleId, capabilities: ['view'], resourceType: 'page', resourceId: pageId, principal, actorSub: OWNER,
    })

  it('revoking the page grant leaves the page-scope assignment working', async () => {
    const p = sub('pg-grant-first')
    await pGrant(p, 'view')
    await pAssign(p)
    expect(await canView(p), 'both in force').toBe(true)
    await pRevoke(p, 'view')
    expect(await canView(p), 'the assignment still confers view').toBe(true)
  }, 120_000)

  it('unassigning the page role leaves the page grant working, and the last removal ends at none', async () => {
    const p = sub('pg-role-first')
    await pAssign(p)
    await pGrant(p, 'view')
    const [row] = await adminPool<{ id: string }[]>`
      SELECT id FROM role_assignments WHERE role_id = ${roleId} AND resource_type = 'page' AND principal = ${p}`
    await unassignRoleInTx(db, fgaClient, app.searchDriver, { tenant, assignmentId: row.id, actorSub: OWNER })
    expect(await canView(p), 'the grant survives the unassign').toBe(true)
    await pRevoke(p, 'view')
    expect(await canView(p), 'the last removal ends access').toBe(false)
  }, 120_000)

  it('revokes a legacy rowless page tuple after it is re-granted', async () => {
    const p = sub('pg-rowless')
    await writeTuples(fgaClient, [{ user: p, relation: 'view_direct', object: `page:${pageId}` }])
    expect(await canView(p), 'legacy tuple confers').toBe(true)
    await pGrant(p, 'view')
    await pRevoke(p, 'view')
    expect(await canView(p), 'access is gone').toBe(false)
  }, 120_000)

  it('page `manage` still grants and revokes through the superset guard', async () => {
    // `manage` is absent from PAGE_CAP_RELATION; built-in grants reach it via allowSuperset -> manage_direct.
    const p = sub('pg-manage')
    await pGrant(p, 'manage')
    expect(await check(fgaClient, p, 'manage', { type: 'page', id: pageId }), 'manage granted').toBe(true)
    await pRevoke(p, 'manage')
    expect(await check(fgaClient, p, 'manage', { type: 'page', id: pageId }), 'manage revoked').toBe(false)
  }, 120_000)
})

// parseDefinition refuses roles carrying `manage`. This inserts one directly to check that
// expansionTuples refuses it too.
describe('a smuggled `manage` role is refused at the second layer', () => {
  it.each(['space', 'page'] as const)('at %s scope it returns 400 and writes no tuple', async (scope) => {
    const smuggled = `refc-smuggled-${scope}-${STAMP}`
    const p = sub(`smuggle-${scope}`)
    const resourceId = scope === 'space' ? spaceId : pageId
    await adminPool`INSERT INTO roles (id, tenant_id, name, capabilities, scope)
                    VALUES (${smuggled}, ${TENANT}, ${smuggled}, ARRAY['manage']::text[], 'resource')`
    try {
      await expect(
        assignRoleInTx(db, fgaClient, app.searchDriver, {
          tenant, roleId: smuggled, capabilities: ['manage' as never],
          resourceType: scope, resourceId, principal: p, actorSub: OWNER,
        }),
      ).rejects.toMatchObject({ statusCode: 400 })
      expect(await check(fgaClient, p, 'manage', { type: scope, id: resourceId }), 'no tuple written').toBe(false)
      const rows = await adminPool`SELECT id FROM role_assignments WHERE role_id = ${smuggled}`
      expect(rows.length, 'no assignment row either').toBe(0)
    } finally {
      await adminPool`DELETE FROM role_assignments WHERE role_id = ${smuggled}`.catch(() => {})
      await adminPool`DELETE FROM roles WHERE id = ${smuggled}`.catch(() => {})
    }
  }, 120_000)
})
