// Space managers may assign roles in their space and on its pages, with the page grant ceiling
// applied to the role's capabilities.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage } from '../routes/pages.js'
import { requireAssignmentAuthority, requireListAuthority, type AnyRoleCapability } from '../routes/roles.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const tag = Date.now().toString(36)
const ADMIN = 'dev-user' // the dev tenant admin (short-circuits every scope)
const MGR = `ras-mgr-${tag}` // manages spaceA only
const SHR = `ras-shr-${tag}` // holds page share_direct on pageA (not a manager)
const OUT = `ras-out-${tag}` // no authority anywhere

let tenant: Tenant
let db: TenantDb
let spaceA: string, spaceB: string, pageA: string, pageB: string, pagePriv: string
const seeded: { user: string; relation: string; object: string }[] = []

const READER: AnyRoleCapability[] = ['view', 'comment', 'edit']
const WITH_ADMIN_CLASS: AnyRoleCapability[] = ['view', 'edit', 'delete'] // `delete` is admin-class → needs manage
const auth = (sub: string, resourceType: 'page' | 'space' | 'tenant', resourceId: string, capabilities: AnyRoleCapability[] = READER) =>
  requireAssignmentAuthority(fgaClient, { sub, tenantId: tenant.id, resourceType, resourceId, capabilities })
const list = (sub: string, resourceType: 'page' | 'space' | 'tenant', resourceId: string) =>
  requireListAuthority(fgaClient, { sub, tenantId: tenant.id, resourceType, resourceId })

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const sa = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: ADMIN, plan: tenant.plan, name: `ras-A-${tag}` })
  const sb = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: ADMIN, plan: tenant.plan, name: `ras-B-${tag}` })
  spaceA = sa.id; spaceB = sb.id
  pageA = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId: spaceA, userId: ADMIN, title: `ras-pA-${tag}` })).id
  pageB = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId: spaceB, userId: ADMIN, title: `ras-pB-${tag}` })).id
  // A private page in spaceA. A space manager has no rights on private pages.
  pagePriv = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId: spaceA, userId: ADMIN, title: `ras-pPriv-${tag}` })).id
  // Write page#space as publishPage does. A draft without it is visible to its creator only.
  seeded.push({ user: `space:${spaceA}`, relation: 'space', object: `page:${pageA}` })
  seeded.push({ user: `space:${spaceB}`, relation: 'space', object: `page:${pageB}` })
  // pagePriv: published and private (the user:*/share_link:* marker pair).
  seeded.push({ user: `space:${spaceA}`, relation: 'space', object: `page:${pagePriv}` })
  seeded.push({ user: 'user:*', relation: 'private', object: `page:${pagePriv}` })
  seeded.push({ user: 'share_link:*', relation: 'private', object: `page:${pagePriv}` })
  // MGR manages spaceA; SHR can only share pageA.
  seeded.push({ user: `user:${MGR}`, relation: 'manager', object: `space:${spaceA}` })
  seeded.push({ user: `user:${SHR}`, relation: 'share_direct', object: `page:${pageA}` })
  await writeTuples(fgaClient, seeded)
}, 60_000)

afterAll(async () => {
  await deleteTuples(fgaClient, seeded).catch(() => {})
  await deletePage(db, fgaClient, driver, { pageId: pageA, userId: ADMIN }).catch(() => {})
  await deletePage(db, fgaClient, driver, { pageId: pageB, userId: ADMIN }).catch(() => {})
  await deletePage(db, fgaClient, driver, { pageId: pagePriv, userId: ADMIN }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: spaceA, userId: ADMIN }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: spaceB, userId: ADMIN }).catch(() => {})
  await db.release()
  await pool.end()
}, 60_000)

describe('requireAssignmentAuthority', () => {
  it('lets a space manager assign in their own space only', async () => {
    await expect(auth(MGR, 'space', spaceA)).resolves.toBeUndefined()
    await expect(auth(OUT, 'space', spaceA)).rejects.toMatchObject({ statusCode: 403 })
    // Not in a space they do not manage.
    await expect(auth(MGR, 'space', spaceB)).rejects.toMatchObject({ statusCode: 403 })
  })

  it('lets a space manager assign any role on a page in their space', async () => {
    // Page manage from the space passes both the share check and the ceiling.
    await expect(auth(MGR, 'page', pageA, READER)).resolves.toBeUndefined()
    await expect(auth(MGR, 'page', pageA, WITH_ADMIN_CLASS)).resolves.toBeUndefined()
    // Not a page outside their space.
    await expect(auth(MGR, 'page', pageB, READER)).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a share-only holder cannot assign an admin-class role', async () => {
    await expect(auth(SHR, 'page', pageA, READER)).resolves.toBeUndefined() // view/comment/edit: reader class
    await expect(auth(SHR, 'page', pageA, WITH_ADMIN_CLASS)).rejects.toMatchObject({ statusCode: 403 }) // `delete` needs manage
    // SHR has no page manage, so the whole assignment is rejected.
  })

  it('tenant scope stays admin-only', async () => {
    await expect(auth(MGR, 'tenant', tenant.id, ['createSpaces'])).rejects.toMatchObject({ statusCode: 403 })
    await expect(auth(ADMIN, 'tenant', tenant.id, ['createSpaces'])).resolves.toBeUndefined()
  })

  it('a tenant admin may assign at every scope', async () => {
    await expect(auth(ADMIN, 'space', spaceB)).resolves.toBeUndefined()
    await expect(auth(ADMIN, 'page', pageB, WITH_ADMIN_CLASS)).resolves.toBeUndefined()
  })

  it('a space manager is refused on a private page', async () => {
    // The inherited manage and share relations exclude private pages.
    await expect(auth(MGR, 'page', pagePriv, READER), 'manager refused on a private page').rejects.toMatchObject({ statusCode: 403 })
    await expect(auth(MGR, 'page', pagePriv, WITH_ADMIN_CLASS)).rejects.toMatchObject({ statusCode: 403 })
    // The tenant admin still reaches it, and MGR cannot list it either.
    await expect(auth(ADMIN, 'page', pagePriv, WITH_ADMIN_CLASS)).resolves.toBeUndefined()
    await expect(list(MGR, 'page', pagePriv)).rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('requireListAuthority', () => {
  it('limits listing to the space manager and the admin', async () => {
    await expect(list(MGR, 'space', spaceA)).resolves.toEqual({ hidden: false })
    await expect(list(MGR, 'page', pageA)).resolves.toEqual({ hidden: false })
    await expect(list(OUT, 'space', spaceA)).rejects.toMatchObject({ statusCode: 403 })
    await expect(list(MGR, 'space', spaceB)).rejects.toMatchObject({ statusCode: 403 })
    await expect(list(ADMIN, 'space', spaceB)).resolves.toEqual({ hidden: false })
  })
})
