// Permission-policy settings: the tenant#space_creator grant, page_creation_policy='managers' (one gate
// in createPage) and the additive page comment override. Real Postgres + OpenFGA.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, check, checkRelation, writeTuples, deleteTuples } from '@wikistead/authz'
import { ensureMembers } from './helpers/membership.js'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { provisionTenant } from '../auth/provisioning.js'
import { createPage, deletePage, guestCreatePublishPage } from '../routes/pages.js'
import { LogicalStorageDriver } from '../storage/index.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)

let tenant: Tenant
let db: TenantDb
// Grant-absent cases use a throwaway tenant: deleting the shared dev tenant's grant
// would 403 the createSpace calls of test files running in parallel.
let tenantT: Tenant
let dbT: TenantDb
let spaceId: string
const EDITOR = 'polset-editor'
const PERSONAL = 'polset-personal'
const grants: { user: string; relation: string; object: string }[] = []
const pages: string[] = []

// The space-creation grant names `tenant:<id>#member`. A `user:*` grant would also match users of
// other tenants.
const wildcardOf = (id: string) => ({ user: `tenant:${id}#member`, relation: 'space_creator', object: `tenant:${id}` })
const setMembersMayCreate = async (id: string, on: boolean) => {
  if (on) await writeTuples(fgaClient, [wildcardOf(id)]).catch(() => {}) // idempotent (already-exists)
  else await deleteTuples(fgaClient, [wildcardOf(id)]).catch(() => {}) // idempotent (may be absent)
}
const setPagePolicy = (v: string) => admin`UPDATE spaces SET page_creation_policy = ${v} WHERE id = ${spaceId}`

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  let t = await registry.findBySlug('polsett')
  if (!t) {
    await provisionTenant(fgaClient, { slug: 'polsett', plan: 'free', admin: { sub: 'dev-user' } })
    t = await registry.findBySlug('polsett')
  }
  tenantT = t!
  dbT = await acquireTenantDb(tenantT)
  // The grant names this tenant's members, so the acting subs need membership
  await ensureMembers(tenant.id, ['dev-user', EDITOR, PERSONAL])
  await ensureMembers(tenantT.id, ['dev-user', EDITOR, PERSONAL])
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'polset' })).id
  grants.push({ user: `user:${EDITOR}`, relation: 'editor_member', object: `space:${spaceId}` })
  await writeTuples(fgaClient, grants)
}, 60_000)

afterAll(async () => {
  await setMembersMayCreate(tenantT.id, true)
  await dbT.release()
  await deleteTuples(fgaClient, grants).catch(() => {})
  for (const id of pages) await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await admin`DELETE FROM spaces WHERE personal_owner_sub = ${PERSONAL}`
  await db.release()
  await pool.end()
  await admin.end()
}, 60_000)

describe('space creation via tenant#space_creator', () => {
  it('lets only admins create without the grant, with personal spaces exempt', async () => {
    await setMembersMayCreate(tenantT.id, false)
    await expect(createSpace(dbT, fgaClient, { tenantId: tenantT.id, userId: EDITOR, plan: tenantT.plan, name: 'blocked' }))
      .rejects.toMatchObject({ statusCode: 403, reason: 'space_creator' })
    // dev-user is this tenant's admin, allowed by the model's `or admin`.
    const s = await createSpace(dbT, fgaClient, { tenantId: tenantT.id, userId: 'dev-user', plan: tenantT.plan, name: 'admin-ok' })
    await deleteSpace(dbT, fgaClient, driver, { tenantId: tenantT.id, spaceId: s.id, userId: 'dev-user' })
    // The personal space is exempt from the space_creator check, so this drives that path directly.
    await admin`UPDATE tenants SET personal_space_pending = true WHERE id = ${tenantT.id}`
    await createSpace(dbT, fgaClient, { tenantId: tenantT.id, userId: PERSONAL, name: 'P', plan: tenantT.plan, personal: true })
    const [row] = await admin<{ id: string }[]>`SELECT id FROM spaces WHERE personal_owner_sub = ${PERSONAL}`
    expect(row).toBeDefined()
  })

  it("with the seeded grant a plain member can create", async () => {
    // The shared dev tenant's grant is never deleted by any test.
    const s = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: EDITOR, plan: tenant.plan, name: 'member-ok' })
    await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: s.id, userId: EDITOR })
  })

  it("one tenant's grant never applies to another", async () => {
    // polsett has no grant and dev does: the same member 403s there while creating fine on dev.
    await setMembersMayCreate(tenantT.id, false)
    await expect(createSpace(dbT, fgaClient, { tenantId: tenantT.id, userId: EDITOR, plan: tenantT.plan, name: 'x-tenant' }))
      .rejects.toMatchObject({ statusCode: 403 })
    const s = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: EDITOR, plan: tenant.plan, name: 'dev-still-ok' })
    await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: s.id, userId: EDITOR })
  })
})

describe('page_creation_policy', () => {
  it("'managers' refuses an editor for create, duplicate and template alike", async () => {
    const seed = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'seed' })
    pages.push(seed.id)
    await admin`UPDATE pages SET published_md = 'seed body', published_at = now() WHERE id = ${seed.id}`
    await setPagePolicy('managers')
    try {
      const expect403 = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ statusCode: 403, code: 'page_creation_policy', reason: 'page_creation_policy' })
      await expect403(createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: EDITOR, title: 'plain' }))
      await expect403(createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: EDITOR, title: 'dup', fromPageId: seed.id }))
      await expect403(createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: EDITOR, title: 'tpl', templateId: 'no-such-template' }))
      // The manager (space creator) passes every form.
      const ok = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'mgr ok' })
      pages.push(ok.id)
    } finally {
      await setPagePolicy('editors')
    }
  })

  it("'managers' also closes guest creation", async () => {
    // guestCreatePublishPage (space edit share links) must check the same setting.
    const storage = new LogicalStorageDriver()
    const elink = { user: 'share_link:polset-elink', relation: 'editor', object: `space:${spaceId}` }
    await writeTuples(fgaClient, [elink])
    await setPagePolicy('managers')
    try {
      await expect(guestCreatePublishPage(db, fgaClient, driver, storage, { tenantId: tenant.id, spaceId, shareLinkId: 'polset-elink', title: 'guest blocked' }))
        .rejects.toMatchObject({ statusCode: 403, code: 'page_creation_policy', reason: 'page_creation_policy' })
      // With the default 'editors', guests can still create.
      await setPagePolicy('editors')
      const g = await guestCreatePublishPage(db, fgaClient, driver, storage, { tenantId: tenant.id, spaceId, shareLinkId: 'polset-elink', title: 'guest ok' })
      pages.push(g.id)
    } finally {
      await setPagePolicy('editors')
      await deleteTuples(fgaClient, [elink]).catch(() => {})
    }
  })

  it("lets the editor create under the default 'editors' and always denies a non-member", async () => {
    const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: EDITOR, title: 'editor ok' })
    pages.push(p.id)
    await setPagePolicy('managers')
    try {
      await expect(createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'polset-outsider', title: 'nope' }))
        .rejects.toMatchObject({ statusCode: 403 })
    } finally {
      await setPagePolicy('editors')
    }
    await expect(createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'polset-outsider', title: 'nope' }))
      .rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('page comment-audience override', () => {
  it('a page can open guest comments but never narrow the space setting', async () => {
    const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'audience' })
    pages.push(p.id)
    // Commenting needs view_base and comment_open, so grant a view link.
    const guest = { user: 'share_link:polset-link', relation: 'view_direct', object: `page:${p.id}` }
    await writeTuples(fgaClient, [guest])
    try {
      // Space closed (default), page closed → guest cannot comment.
      expect(await check(fgaClient, 'share_link:polset-link', 'comment', { type: 'page', id: p.id })).toBe(false)
      // The page opens comments to guests only (share_link:* without user:*).
      await writeTuples(fgaClient, [{ user: 'share_link:*', relation: 'comment_open', object: `page:${p.id}` }])
      expect(await check(fgaClient, 'share_link:polset-link', 'comment', { type: 'page', id: p.id })).toBe(true)
      // Members stay closed on this page: the two wildcards are independent.
      expect(await checkRelation(fgaClient, 'user:*', 'comment_open', { type: 'page', id: p.id })).toBe(false)
      // Additive: with the space open, deleting the page tuple does not close the page. Inheritance
      // needs the page#space link that publish writes, and this page is a draft.
      await deleteTuples(fgaClient, [{ user: 'share_link:*', relation: 'comment_open', object: `page:${p.id}` }])
      const spaceLink = { user: `space:${spaceId}`, relation: 'space', object: `page:${p.id}` }
      await writeTuples(fgaClient, [spaceLink, { user: 'share_link:*', relation: 'comment_open', object: `space:${spaceId}` }])
      try {
        expect(await check(fgaClient, 'share_link:polset-link', 'comment', { type: 'page', id: p.id })).toBe(true)
      } finally {
        await deleteTuples(fgaClient, [spaceLink, { user: 'share_link:*', relation: 'comment_open', object: `space:${spaceId}` }])
      }
    } finally {
      await deleteTuples(fgaClient, [guest]).catch(() => {})
    }
  })
})
