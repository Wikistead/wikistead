import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { fgaClient, check, writeTuples, deleteTuples } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { ensureMembers } from './helpers/membership.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import {
  createPage, publishPage, trashPage, restorePage, permanentlyDeletePage, listSpaceTrash,
  grantPageAccess, revokePageAccess, listAllPageAccess, restrictPageAccess, listAllPageRestrictions,
  unrestrictPageAccess, isPagePrivate,
} from '../routes/pages.js'
import { createShareLink, listShareLinks, revokeShareLink } from '../routes/share-links.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()

let tenant: Tenant
let db: TenantDb
let spaceId: string
const P = (id: string) => ({ type: 'page' as const, id })
const S = (id: string) => ({ type: 'space' as const, id })
const DEL = 'crrsplit-deleter'
const SHR = 'crrsplit-sharer'
const PUB = 'crrsplit-publisher'
// A tenant member with none of these capabilities, so a refusal reflects the gate and not tenant membership.
const NOB = 'crrsplit-nobody'

async function makePage(title: string): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title })
  return p.id
}

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  await ensureMembers(tenant.id, [NOB])
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'crrsplit' })).id
}, 60_000)

afterAll(async () => {
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end()
}, 60_000)

describe('split-verb route gates', () => {
  it('delete-only runs the trash lifecycle but cannot grant or publish', async () => {
    const pageId = await makePage('del-target')
    // Listing the trash is gated on space view, so the delete role also needs a space-level view grant.
    const grant = { user: `user:${DEL}`, relation: 'delete_direct', object: `page:${pageId}` }
    const viewer = { user: `user:${DEL}`, relation: 'viewer', object: `space:${spaceId}` }
    await writeTuples(fgaClient, [grant, viewer])
    try {
      await expect(grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: DEL, grantee: 'user:x', relation: 'view' }))
        .rejects.toMatchObject({ statusCode: 403 })
      await expect(publishPage(db, fgaClient, driver, storage, { pageId, subject: `user:${DEL}`, createdBy: `user:${DEL}` }))
        .rejects.toMatchObject({ statusCode: 403 })
      await trashPage(db, fgaClient, driver, { pageId, userId: DEL })
      const listing = await listSpaceTrash(db, fgaClient, { spaceId, userId: DEL })
      expect(listing.some((e) => e.id === pageId), 'delete-only sees its trash entry').toBe(true)
      await restorePage(db, fgaClient, driver, { pageId, userId: DEL })
      await trashPage(db, fgaClient, driver, { pageId, userId: DEL })
      await permanentlyDeletePage(db, fgaClient, driver, { pageId, userId: DEL })
    } finally {
      await deleteTuples(fgaClient, [grant]).catch(() => {})
      await deleteTuples(fgaClient, [viewer]).catch(() => {})
    }
  })

  it('share-only manages grants, restrictions and links but cannot trash', async () => {
    const pageId = await makePage('share-target')
    const grant = { user: `user:${SHR}`, relation: 'share_direct', object: `page:${pageId}` }
    await writeTuples(fgaClient, [grant])
    try {
      await grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: SHR, grantee: 'user:crrsplit-guest1', relation: 'view' })
      expect((await listAllPageAccess(fgaClient, db, { pageId, tenantId: tenant.id, userId: SHR })).some((g) => g.grantee === 'user:crrsplit-guest1')).toBe(true)
      await restrictPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: SHR, principal: 'user:crrsplit-bad' })
      expect((await listAllPageRestrictions(db, fgaClient, { pageId, userId: SHR })).some((r) => r.principal === 'user:crrsplit-bad')).toBe(true)
      await unrestrictPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: SHR, principal: 'user:crrsplit-bad' })
      await revokePageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: SHR, grantee: 'user:crrsplit-guest1', relation: 'view' })
      const link = await createShareLink(db, fgaClient, { tenantId: tenant.id, resource: P(pageId), capability: 'view', userId: SHR, plan: tenant.plan, expiresInSeconds: null })
      expect(link.id).toBeTruthy()
      // Listing and revoking links is share-class. A link id without a password is a credential,
      // so check as SHR. dev-user owns the space and passes either gate.
      expect((await listShareLinks(db, fgaClient, { resource: P(pageId), userId: SHR })).links.some((l) => l.id === link.id)).toBe(true)
      await expect(listShareLinks(db, fgaClient, { resource: P(pageId), userId: NOB })).rejects.toMatchObject({ statusCode: 403 })
      await expect(revokeShareLink(db, fgaClient, { id: link.id, userId: NOB, tenantId: tenant.id })).rejects.toMatchObject({ statusCode: 403 })
      await revokeShareLink(db, fgaClient, { id: link.id, userId: SHR, tenantId: tenant.id })
      expect((await listShareLinks(db, fgaClient, { resource: P(pageId), userId: SHR })).links.some((l) => l.id === link.id)).toBe(false)
      await expect(trashPage(db, fgaClient, driver, { pageId, userId: SHR })).rejects.toMatchObject({ statusCode: 403 })
    } finally {
      await deleteTuples(fgaClient, [grant]).catch(() => {})
      await trashPage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
    }
  })

  it("space-level `sharer` lists and revokes the space's links", async () => {
    // On a space, `share` resolves to `sharer`, which does not include managers. The gate accepts share or manage,
    // so the share branch needs its own case.
    const grant = { user: `user:${SHR}`, relation: 'sharer', object: `space:${spaceId}` }
    await writeTuples(fgaClient, [grant])
    let link: { id: string } | null = null
    try {
      link = await createShareLink(db, fgaClient, { tenantId: tenant.id, resource: S(spaceId), capability: 'view', userId: SHR, plan: tenant.plan, expiresInSeconds: null })
      expect((await listShareLinks(db, fgaClient, { resource: S(spaceId), userId: SHR })).links.some((l) => l.id === link!.id)).toBe(true)
      await expect(listShareLinks(db, fgaClient, { resource: S(spaceId), userId: NOB })).rejects.toMatchObject({ statusCode: 403 })
      await revokeShareLink(db, fgaClient, { id: link.id, userId: SHR, tenantId: tenant.id })
      expect((await listShareLinks(db, fgaClient, { resource: S(spaceId), userId: SHR })).links.some((l) => l.id === link!.id)).toBe(false)
    } finally {
      if (link) await revokeShareLink(db, fgaClient, { id: link.id, userId: 'dev-user', tenantId: tenant.id }).catch(() => {})
      await deleteTuples(fgaClient, [grant]).catch(() => {})
    }
  })

  it('publish-only publishes a draft but cannot trash or grant', async () => {
    const pageId = await makePage('pub-target')
    const grant = { user: `user:${PUB}`, relation: 'publish_direct', object: `page:${pageId}` }
    await writeTuples(fgaClient, [grant])
    try {
      const r = await publishPage(db, fgaClient, driver, storage, { pageId, subject: `user:${PUB}`, createdBy: `user:${PUB}` })
      expect(r.publishedAt).toBeTruthy()
      await expect(trashPage(db, fgaClient, driver, { pageId, userId: PUB })).rejects.toMatchObject({ statusCode: 403 })
      await expect(grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: PUB, grantee: 'user:y', relation: 'view' }))
        .rejects.toMatchObject({ statusCode: 403 })
    } finally {
      await deleteTuples(fgaClient, [grant]).catch(() => {})
      await trashPage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
    }
  })

  it('share-only may grant reader and writer relations but not admin ones without manage', async () => {
    const pageId = await makePage('ceiling-target')
    const grant = { user: `user:${SHR}`, relation: 'share_direct', object: `page:${pageId}` }
    await writeTuples(fgaClient, [grant])
    try {
      // Reader/writer class: allowed (view / comment / edit).
      for (const relation of ['view', 'comment', 'edit'] as const) {
        await grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: SHR, grantee: 'user:crrsplit-rw', relation })
        await revokePageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: SHR, grantee: 'user:crrsplit-rw', relation })
      }
      // Admin relations, including share itself, are refused with 403 whether granted to self or to others.
      for (const relation of ['manage', 'moderate', 'delete', 'share', 'settings', 'publish'] as const) {
        await expect(grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: SHR, grantee: `user:${SHR}`, relation }), `self ${relation}`)
          .rejects.toMatchObject({ statusCode: 403 })
        await expect(grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: SHR, grantee: 'user:crrsplit-other', relation }), `other ${relation}`)
          .rejects.toMatchObject({ statusCode: 403 })
      }
      // A share-only principal cannot strip a manager either (revoke has the same ceiling).
      await expect(revokePageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: SHR, grantee: 'user:dev-user', relation: 'manage' }))
        .rejects.toMatchObject({ statusCode: 403 })
      // SHR still has no manage on the page.
      expect(await check(fgaClient, `user:${SHR}`, 'manage', P(pageId))).toBe(false)
      // A manager can still grant admin relations.
      await grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user', grantee: 'user:crrsplit-newmgr', relation: 'manage' })
      expect(await check(fgaClient, 'user:crrsplit-newmgr', 'manage', P(pageId))).toBe(true)
      await revokePageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user', grantee: 'user:crrsplit-newmgr', relation: 'manage' })
    } finally {
      await deleteTuples(fgaClient, [grant]).catch(() => {})
      await trashPage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
    }
  })

  it('share-class operations return 404 on a trashed page until restore', async () => {
    const pageId = await makePage('trash-not-found')
    // Before trashing, the manager can perform the operation.
    await grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user', grantee: 'user:crrsplit-pre', relation: 'view' })
    expect(await isPagePrivate(db, fgaClient, { pageId, userId: 'dev-user' })).toMatchObject({ private: false })
    await trashPage(db, fgaClient, driver, { pageId, userId: 'dev-user' })
    // Trashed: every share-class call returns 404, never 403, so it is indistinguishable from a missing page.
    const expect404 = (p: Promise<unknown>, label: string) => expect(p, label).rejects.toMatchObject({ statusCode: 404 })
    await expect404(grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user', grantee: 'user:z', relation: 'view' }), 'grant')
    await expect404(listAllPageAccess(fgaClient, db, { pageId, tenantId: tenant.id, userId: 'dev-user' }), 'list access')
    await expect404(restrictPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user', principal: 'user:z' }), 'restrict')
    await expect404(isPagePrivate(db, fgaClient, { pageId, userId: 'dev-user' }), 'private read')
    await expect404(createShareLink(db, fgaClient, { tenantId: tenant.id, resource: P(pageId), capability: 'view', userId: 'dev-user', plan: tenant.plan, expiresInSeconds: null }), 'link create')
    // Restoring brings the operations back.
    await restorePage(db, fgaClient, driver, { pageId, userId: 'dev-user' })
    expect((await listAllPageAccess(fgaClient, db, { pageId, tenantId: tenant.id, userId: 'dev-user' })).some((g) => g.grantee === 'user:crrsplit-pre')).toBe(true)
    await trashPage(db, fgaClient, driver, { pageId, userId: 'dev-user' })
    await permanentlyDeletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' })
  })

  it('manage passes grant, publish and the trash lifecycle', async () => {
    const pageId = await makePage('mgr-target')
    await grantPageAccess(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user', grantee: 'user:crrsplit-m', relation: 'edit' })
    const r = await publishPage(db, fgaClient, driver, storage, { pageId, subject: 'user:dev-user', createdBy: 'user:dev-user' })
    expect(r.publishedAt).toBeTruthy()
    await trashPage(db, fgaClient, driver, { pageId, userId: 'dev-user' })
    await restorePage(db, fgaClient, driver, { pageId, userId: 'dev-user' })
    expect(await check(fgaClient, 'user:crrsplit-m', 'edit', P(pageId))).toBe(true)
    await trashPage(db, fgaClient, driver, { pageId, userId: 'dev-user' })
    await permanentlyDeletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' })
  })
})
