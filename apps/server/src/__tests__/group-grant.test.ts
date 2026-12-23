// The grant must use the group id the membership sync writes, computed server-side.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, checkRelation } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { createSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import { grantSpaceAccess, revokeSpaceAccess, listTenantGroups, listAllSpaceAccess } from '../routes/spaces.js'
import { grantPageAccess } from '../routes/pages.js'
import { groupFgaId, groupGrantee, syncMemberGroups } from '../auth/group-sync.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const MANAGER = 'dev-user' // tenant_dev admin (seed) → space manager via inheritance
const MEMBER = 'grant-grp-member' // synced into "Engineering"
const STRANGER = 'grant-grp-stranger' // in no group
const GROUP = 'Engineering'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb
let spaceId: string
let pageId: string

const cleanupFga = async () => {
  // Delete memberships one at a time (deleteTuples is not idempotent) so leftovers do not cause a
  // duplicate write.
  const { deleteTuples } = await import('@wikistead/authz')
  for (const g of ['Engineering', 'Sales']) {
    await deleteTuples(fgaClient, [{ user: `user:${MEMBER}`, relation: 'member', object: `group:${groupFgaId(T, g)}` }]).catch(() => {})
  }
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(T))
  const space = await createSpace(db, fgaClient, { tenantId: T, userId: MANAGER, plan: 'free', name: 'group-grant-space' })
  spaceId = space.id
  const page = await createPage(db, fgaClient, app.searchDriver, { tenantId: T, spaceId, userId: MANAGER, title: 'Group Grant Page' })
  pageId = page.id
  // members.groups source rows (what listTenantGroups reads). MEMBER is in Engineering+Sales.
  await admin`INSERT INTO members (tenant_id, sub, email, groups) VALUES (${T}, ${MEMBER}, 'm@x.test', ${db.sql.array(['Engineering', 'Sales'])})
              ON CONFLICT (tenant_id, sub) DO UPDATE SET groups = EXCLUDED.groups`
    // A different tenant's member with its own group, which must not leak into tenant_dev's list.
  await admin`INSERT INTO members (tenant_id, sub, email, groups) VALUES ('tenant_acme', 'acme-m', 'a@x.test', ${db.sql.array(['AcmeSecretTeam'])})
              ON CONFLICT (tenant_id, sub) DO UPDATE SET groups = EXCLUDED.groups`
  // FGA: MEMBER synced into Engineering (by the group sync). STRANGER is in nothing.
  await cleanupFga()
  await syncMemberGroups(fgaClient, T, MEMBER, [], ['Engineering', 'Sales'])
})

afterAll(async () => {
  await revokeSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T, userId: MANAGER, grantee: groupGrantee(T, GROUP), capability: 'view' }).catch(() => {})
  await cleanupFga()
  await admin`DELETE FROM members WHERE sub = ${MEMBER}`.catch(() => {})
  await admin`DELETE FROM members WHERE sub = 'acme-m'`.catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
})

// The sync converges: a `members.groups` mirror that disagrees with FGA (e.g. after a store rebuild)
// must not fail the login.
describe('the group sync converges instead of failing on a stale mirror', () => {
  // Uses a throwaway sub, because the grant tests below depend on MEMBER's sync.
  const GHOST = 'grant-grp-ghost'
  it('a delete whose tuple is already gone is convergence, not failure', async () => {
    // The mirror says the member is in Engineering, but the store has no such tuple.
    await expect(
      syncMemberGroups(fgaClient, T, GHOST, ['Engineering'], []),
    ).resolves.toBeUndefined()
  })
  it('a write whose tuple already exists is convergence too', async () => {
    await syncMemberGroups(fgaClient, T, GHOST, [], ['Engineering']) // real write
    await expect(
      syncMemberGroups(fgaClient, T, GHOST, [], ['Engineering']), // mirror said [], store already has it
    ).resolves.toBeUndefined()
    // fga.check directly: checkRelation takes page or space only.
    const has = await fgaClient.check({ user: `user:${GHOST}`, relation: 'member', object: `group:${groupFgaId(T, GROUP)}` })
    expect(Boolean(has.allowed), 'and the goal state actually holds').toBe(true)
    await syncMemberGroups(fgaClient, T, GHOST, ['Engineering'], []) // real delete
  })
})

describe('grant access to a group by name', () => {
  it('groupGrantee resolves name → the same id the group sync wrote', () => {
    expect(groupGrantee(T, GROUP)).toBe(`group:${groupFgaId(T, GROUP)}#member`)
  })

  it('granting a space to a group by name lets a synced member view it while a non-member cannot', async () => {
    expect(await checkRelation(fgaClient, `user:${MEMBER}`, 'viewer', { type: 'space', id: spaceId })).toBe(false) // before
    await grantSpaceAccess(db, fgaClient, app.searchDriver, {
      spaceId, tenantId: T, userId: MANAGER, grantee: groupGrantee(T, GROUP), capability: 'view',
    })
    expect(await checkRelation(fgaClient, `user:${MEMBER}`, 'viewer', { type: 'space', id: spaceId })).toBe(true) // member of Engineering resolves
    // A member view grant also writes viewer_member (inherited by template#view).
    expect(await checkRelation(fgaClient, `user:${MEMBER}`, 'viewer_member', { type: 'space', id: spaceId })).toBe(true)
    expect(await checkRelation(fgaClient, `user:${STRANGER}`, 'viewer', { type: 'space', id: spaceId })).toBe(false) // not in the group
    // The access list resolves the hashed grantee id back to the group name.
    const listed = await listAllSpaceAccess(fgaClient, db, { spaceId, tenantId: T, userId: MANAGER })
    expect(listed.find((g) => g.grantee === groupGrantee(T, GROUP))?.groupName).toBe('Engineering')
    await revokeSpaceAccess(db, fgaClient, app.searchDriver, {
      spaceId, tenantId: T, userId: MANAGER, grantee: groupGrantee(T, GROUP), capability: 'view',
    })
    expect(await checkRelation(fgaClient, `user:${MEMBER}`, 'viewer', { type: 'space', id: spaceId })).toBe(false) // revoke removes it
    expect(await checkRelation(fgaClient, `user:${MEMBER}`, 'viewer_member', { type: 'space', id: spaceId })).toBe(false) // revoke removes the pair
  })

  it('granting a page to a group by name resolves view for a synced member', async () => {
    await grantPageAccess(db, fgaClient, app.searchDriver, {
      pageId, tenantId: T, userId: MANAGER, grantee: groupGrantee(T, GROUP), relation: 'view',
    })
    expect(await checkRelation(fgaClient, `user:${MEMBER}`, 'view', { type: 'page', id: pageId })).toBe(true)
    expect(await checkRelation(fgaClient, `user:${STRANGER}`, 'view', { type: 'page', id: pageId })).toBe(false)
  })

  it('a grant to a group no longer in any member (renamed/emptied at IdP) shows the raw id', async () => {
    // groupFgaId is one-way: a name in no member's groups cannot be recovered, so the list shows the raw
    // grantee. The grant still works once a member syncs into the group.
    const ghost = groupGrantee(T, 'Ghost')
    await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T, userId: MANAGER, grantee: ghost, capability: 'view' })
    const listed = await listAllSpaceAccess(fgaClient, db, { spaceId, tenantId: T, userId: MANAGER })
    const row = listed.find((g) => g.grantee === ghost)
    expect(row).toBeDefined()
    expect(row!.groupName).toBeUndefined() // unknown id → no name → UI shows the raw grantee
    await revokeSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: T, userId: MANAGER, grantee: ghost, capability: 'view' }).catch(() => {})
  })

  it('the group source is manage-gated and tenant-scoped (no cross-tenant leak)', async () => {
    // The response is paged, and paging is covered in group-names-paged.
    const { groups } = await listTenantGroups(db, fgaClient, { spaceId, userId: MANAGER })
    expect(groups).toContain('Engineering')
    expect(groups).toContain('Sales')
    expect(groups).not.toContain('AcmeSecretTeam') // RLS: another tenant's group never leaks
  })

  it('a non-manager cannot list the group source', async () => {
    await expect(listTenantGroups(db, fgaClient, { spaceId, userId: STRANGER }))
      .rejects.toMatchObject({ statusCode: 403 })
  })
})
