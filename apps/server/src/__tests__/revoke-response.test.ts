// A revoke that removes no access must not report success.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, writeTuples } from '@wikistead/authz'
import { onDomainEvent } from '@wikistead/events'
import { createSpace, deleteSpace, grantSpaceAccess, revokeSpaceAccess } from '../routes/spaces.js'
import { createPage, deletePage, publishPage, grantPageAccess, revokePageAccess } from '../routes/pages.js'
import { assignRoleInTx, unassignRoleInTx } from '../routes/roles.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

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
let roleA = ''
let roleB = ''

const sub = (n: string) => `user:revokeresp-${n}-${STAMP}`
const P = { type: 'page' as const, id: '' }

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: `revokeresp-${STAMP}` })).id
  pageId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER, title: `revokeresp-${STAMP}` })).id
  P.id = pageId
  await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
  roleA = `revokeresp-a-${STAMP}`
  roleB = `revokeresp-b-${STAMP}`
  // Two different roles that both confer `view`.
  await adminPool`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${roleA}, ${TENANT}, ${roleA}, ARRAY['view']::text[], 'resource')`
  await adminPool`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${roleB}, ${TENANT}, ${roleB}, ARRAY['view']::text[], 'resource')`
}, 120_000)

afterAll(async () => {
  await adminPool`DELETE FROM role_assignments WHERE resource_id IN (${spaceId}, ${pageId})`.catch(() => {})
  await adminPool`DELETE FROM roles WHERE id IN (${roleA}, ${roleB})`.catch(() => {})
  await deletePage(db, fgaClient, app.searchDriver, { pageId, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  // Scoped to this file's page, so other suites' queued rows survive.
  await adminPool`DELETE FROM search_outbox WHERE tenant_id = ${TENANT} AND page_id = ${pageId}`.catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

const assign = (roleId: string, resourceType: 'page' | 'space', resourceId: string, principal: string) =>
  assignRoleInTx(db, fgaClient, app.searchDriver, {
    tenant, roleId, capabilities: ['view'], resourceType, resourceId, principal, actorSub: OWNER,
  })
const canView = (principal: string) => check(fgaClient, principal, 'view', P)


// Capture the revocation webhooks fired during `fn`.
async function firedRevokes(fn: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = []
  const off = onDomainEvent((e) => {
    if (e.type === 'page.access_revoked' || e.type === 'space.access_revoked') seen.push(e.type)
  })
  try { await fn().catch(() => {}) } finally { off() }
  // emit() is synchronous, so nothing is in flight here.
  return seen
}

describe('page revokes that change no access', () => {
  it('unassigning the only role removes the access', async () => {
    const p = sub('pg-single')
    const a = await assign(roleA, 'page', pageId, p)
    expect(await canView(p), 'assigned').toBe(true)
    const out = await unassignRoleInTx(db, fgaClient, app.searchDriver, { tenant, assignmentId: a, actorSub: OWNER })
    expect(out.deleted).toBe(true)
    expect(out.stillCovered, 'nothing else grants view').toEqual([])
    expect(await canView(p), 'the access is gone').toBe(false)
  }, 120_000)

  it('unassigning one of two roles names what still grants view', async () => {
    const p = sub('pg-two-roles')
    const a = await assign(roleA, 'page', pageId, p)
    await assign(roleB, 'page', pageId, p)
    const out = await unassignRoleInTx(db, fgaClient, app.searchDriver, { tenant, assignmentId: a, actorSub: OWNER })
    expect(out.deleted, 'the row was deleted').toBe(true)
    // The row deletion is a real change, but the caller must learn what still grants access.
    expect(out.stillCovered.map((c) => c.capability)).toEqual(['view'])
    expect(out.stillCovered[0].via, 'names the covering role').toBe(roleB)
    expect(await canView(p), 'the access remains').toBe(true)
  }, 120_000)

  it('revoking a covered direct grant returns 409 with no webhook', async () => {
    const p = sub('pg-grant-covered')
    // A grant with no assignment row, plus a role conferring the same capability. Nothing can be
    // deleted.
    await writeTuples(fgaClient, [{ user: p, relation: 'view_direct', object: `page:${pageId}` }])
    await assign(roleA, 'page', pageId, p) // the covering assignment

    const fired = await firedRevokes(() =>
      revokePageAccess(db, fgaClient, app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, grantee: p, relation: 'view', plan: 'business' }),
    )
    // The call rejects with the coverage.
    await expect(
      revokePageAccess(db, fgaClient, app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, grantee: p, relation: 'view', plan: 'business' }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'still_covered', coveredBy: [roleA] })

    expect(fired, 'no webhook for a revoke that did not happen').toEqual([])
    expect(await canView(p), 'the covering role keeps the access (reference count)').toBe(true)
  }, 120_000)

  it('HTTP revoke returns 409 with coveredBy, or 200 with stillCovered', async () => {
    const p = sub('pg-http')
    await writeTuples(fgaClient, [{ user: p, relation: 'view_direct', object: `page:${pageId}` }])
    await assign(roleA, 'page', pageId, p)
    const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
    const refused = await app.inject({ method: 'DELETE', url: `/pages/${pageId}/access`, headers: H, payload: { grantee: p, relation: 'view' } })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ code: 'still_covered', coveredBy: [roleA] })

    // Once the covering role is removed, the grant can be revoked.
    const [asg] = await adminPool<{ id: string }[]>`SELECT id FROM role_assignments WHERE role_id = ${roleA} AND resource_id = ${pageId} AND principal = ${p}`
    await unassignRoleInTx(db, fgaClient, app.searchDriver, { tenant, assignmentId: asg.id, actorSub: OWNER })
    const ok = await app.inject({ method: 'DELETE', url: `/pages/${pageId}/access`, headers: H, payload: { grantee: p, relation: 'view' } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toMatchObject({ removed: true, stillCovered: [] })
    expect(await canView(p), 'the access is gone').toBe(false)
  }, 120_000)
})

describe('coverage comes from FGA tuples', () => {
  it('reports a covering tuple that has no assignment row', async () => {
    // Here the rowless grant survives and the role is removed. The assignment does not own that leaf,
    // so coverage must be read from FGA. role_assignments alone would miss it.
    const p = sub('pg-rowless-covers')
    await writeTuples(fgaClient, [{ user: p, relation: 'view_direct', object: `page:${pageId}` }])
    const a = await assign(roleA, 'page', pageId, p)
    const out = await unassignRoleInTx(db, fgaClient, app.searchDriver, { tenant, assignmentId: a, actorSub: OWNER })
    expect(out.deleted).toBe(true)
    expect(await canView(p), 'the rowless grant still confers view').toBe(true)
    // Named by the capability: a direct `view` grant is what the client calls a viewer.
    expect(out.stillCovered).toEqual([{ capability: 'view', via: 'view' }])
  }, 120_000)

  it('no revocation webhook when no access is lost', async () => {
    const p = sub('pg-audit-action')
    await grantPageAccess(db, fgaClient, app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, grantee: p, relation: 'view', plan: 'business' })
    await assign(roleA, 'page', pageId, p) // covers `view` from another row
    const [grantRow] = await adminPool<{ id: string }[]>`
      SELECT id FROM role_assignments WHERE resource_type = 'page' AND resource_id = ${pageId} AND principal = ${p} AND builtin_capability = 'view'`
    // Measure around this one call, because earlier tests revoke on the same page.
    const fired = await firedRevokes(() =>
      revokePageAccess(db, fgaClient, app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, grantee: p, relation: 'view', plan: 'business' }),
    )
    expect(grantRow, 'the grant has a row').toBeTruthy()
    expect(fired, 'no access_revoked webhook: the principal lost nothing').toEqual([])
    expect(await canView(p), 'and the role still confers view').toBe(true)
  }, 120_000)

  it('a real revocation fires its webhook', async () => {
    // Also check the event still fires when access is really removed.
    const p = sub('pg-real-revoke')
    await grantPageAccess(db, fgaClient, app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, grantee: p, relation: 'view', plan: 'business' })
    expect(await canView(p), 'granted').toBe(true)
    const fired = await firedRevokes(() =>
      revokePageAccess(db, fgaClient, app.searchDriver, { pageId, tenantId: TENANT, userId: OWNER, grantee: p, relation: 'view', plan: 'business' }),
    )
    expect(fired, 'the webhook fires for a real revocation').toEqual(['page.access_revoked'])
    expect(await canView(p), 'access really went').toBe(false)
  }, 120_000)

  it('hides role names from a caller with only share', async () => {
    // Page revoke needs `share` but role definitions need `manage`, so a coverage report must not leak
    // role names to a share-only holder.
    const victim = sub('pg-redact-victim')
    const sharer = sub('pg-redact-sharer')
    await writeTuples(fgaClient, [{ user: victim, relation: 'view_direct', object: `page:${pageId}` }])
    await assign(roleA, 'page', pageId, victim)
    await writeTuples(fgaClient, [{ user: sharer, relation: 'share_direct', object: `page:${pageId}` }])
    expect(await check(fgaClient, sharer, 'manage', P), 'the sharer is not a manager').toBe(false)

    const asSharer = { pageId, tenantId: TENANT, userId: sharer.slice('user:'.length), grantee: victim, relation: 'view', plan: 'business' }
    await expect(revokePageAccess(db, fgaClient, app.searchDriver, asSharer))
      .rejects.toMatchObject({ statusCode: 409, code: 'still_covered', coveredBy: [] })
    // A manager, who can read the name from the role endpoints, does get it.
    await expect(revokePageAccess(db, fgaClient, app.searchDriver, { ...asSharer, userId: OWNER }))
      .rejects.toMatchObject({ statusCode: 409, coveredBy: [roleA] })
  }, 120_000)
})

describe('space revokes', () => {
  const canViewSpace = (p: string) => check(fgaClient, p, 'view', P) // page inherits the space viewer grant

  it('unassigning the only role removes access with no coverage', async () => {
    const p = sub('sp-single')
    const a = await assign(roleA, 'space', spaceId, p)
    expect(await canViewSpace(p)).toBe(true)
    const out = await unassignRoleInTx(db, fgaClient, app.searchDriver, { tenant, assignmentId: a, actorSub: OWNER })
    expect(out.stillCovered).toEqual([])
    expect(await canViewSpace(p)).toBe(false)
  }, 120_000)

  it('unassigning one of two roles names the other', async () => {
    const p = sub('sp-two-roles')
    const a = await assign(roleA, 'space', spaceId, p)
    await assign(roleB, 'space', spaceId, p)
    const out = await unassignRoleInTx(db, fgaClient, app.searchDriver, { tenant, assignmentId: a, actorSub: OWNER })
    expect(out.stillCovered.map((c) => `${c.capability}@${c.via}`)).toEqual([`view@${roleB}`])
    expect(await canViewSpace(p), 'still granted by the other role').toBe(true)
  }, 120_000)

  it('revoking a covered rowless grant returns 409 with no webhook', async () => {
    const p = sub('sp-grant-covered')
    await writeTuples(fgaClient, [
      { user: p, relation: 'viewer', object: `space:${spaceId}` },
      { user: p, relation: 'viewer_member', object: `space:${spaceId}` },
    ])
    await assign(roleA, 'space', spaceId, p)

    const fired = await firedRevokes(() =>
      revokeSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capability: 'view', plan: 'business' }),
    )
    await expect(
      revokeSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: TENANT, userId: OWNER, grantee: p, capability: 'view', plan: 'business' }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'still_covered', coveredBy: [roleA] })
    expect(fired, 'no webhook').toEqual([])
    expect(await canViewSpace(p), 'the role still grants it').toBe(true)
  }, 120_000)
})
