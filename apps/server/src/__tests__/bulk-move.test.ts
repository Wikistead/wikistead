// movePage only needs `edit` on the destination, so bulk move checks `manage` on both spaces itself.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples, check } from '@wikistead/authz'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, publishPage, bulkMovePages, BULK_MOVE_CAP } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
// Not a tenant admin: admins manage every space, which would hide the destination check.
const CALLER = 'bulk-move-caller'  // plain member with space_creator, manages only what they create
const OTHER = 'dev-user'           // owns a third space the caller can see but not manage

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
let source = ''
let dest = ''
let foreign = ''                   // a space CALLER can view but not manage
const ids: string[] = []

async function mkPage(title: string, spaceId = source, userId = CALLER): Promise<string> {
  const p = await createPage(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId, userId, title })
  ids.push(p.id)
  return p.id
}
const spaceOf = async (id: string) =>
  (await db.sql<{ space_id: string }[]>`SELECT space_id FROM pages WHERE id = ${id}`)[0]?.space_id ?? null

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  tenant = asTenant(TENANT)
  db = await acquireTenantDb(tenant)
  // The caller needs membership and `space_creator` to create the source and destination spaces.
  await writeTuples(fgaClient, [
    { user: `user:${CALLER}`, relation: 'member', object: `tenant:${tenant.id}` },
    { user: `user:${CALLER}`, relation: 'space_creator', object: `tenant:${tenant.id}` },
  ]).catch(() => {})
  source = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: CALLER, plan: tenant.plan, name: 'bulk-move-src' })).id
  dest = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: CALLER, plan: tenant.plan, name: 'bulk-move-dst' })).id
  foreign = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: OTHER, plan: tenant.plan, name: 'bulk-move-foreign' })).id
  // `editor_member` gives `edit` without `manage`, so a refusal can only come from the `manage` check.
  await writeTuples(fgaClient, [{ user: `user:${CALLER}`, relation: 'editor_member', object: `space:${foreign}` }])
}, 90_000)

afterAll(async () => {
  for (const id of ids) await deletePage(db, fgaClient, app.searchDriver, { pageId: id, userId: CALLER }).catch(() => {})
  await deleteTuples(fgaClient, [{ user: `user:${CALLER}`, relation: 'editor_member', object: `space:${foreign}` }]).catch(() => {})
  await deleteTuples(fgaClient, [
    { user: `user:${CALLER}`, relation: 'space_creator', object: `tenant:${TENANT}` },
    { user: `user:${CALLER}`, relation: 'member', object: `tenant:${TENANT}` },
  ]).catch(() => {})
  for (const s of [source, dest]) await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId: s, userId: CALLER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId: foreign, userId: OTHER }).catch(() => {})
  await adminPool`DELETE FROM members WHERE sub = ${CALLER}`.catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 90_000)

describe('bulkMovePages', () => {
  it('refuses a destination the caller can view but not manage, and moves nothing', async () => {
    const p = await mkPage('move-foreign')
    // The caller can edit the destination but not manage it.
    expect(await check(fgaClient, `user:${CALLER}`, 'edit', { type: 'space', id: foreign }), 'edit: yes').toBe(true)
    expect(await check(fgaClient, `user:${CALLER}`, 'manage', { type: 'space', id: foreign }), 'manage: no').toBe(false)
    const admin = await fgaClient.check({ user: `user:${CALLER}`, relation: 'admin', object: `tenant:${TENANT}` })
    expect(admin.allowed, 'the caller is not a tenant admin').toBe(false)

    await expect(bulkMovePages(db, fgaClient, app.searchDriver, {
      spaceId: source, targetSpaceId: foreign, pageIds: [p], userId: CALLER,
    })).rejects.toMatchObject({ statusCode: 404 }) // 404 so the space's existence is not revealed
    expect(await spaceOf(p), 'the page did not move').toBe(source)
  })

  it('moves the selection, its subtree and FGA links into a managed space', async () => {
    const parent = await mkPage('move-parent')
    const child = await createPage(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId: source, userId: CALLER, title: 'move-child', parentId: parent })
    ids.push(child.id)
    // `page#space` is written at publish, so drafts would skip the FGA side of the move.
    for (const id of [parent, child.id]) {
      await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: id, subject: `user:${CALLER}`, createdBy: `user:${CALLER}` })
    }
    const linkedTo = async (pageId: string, spaceId: string) =>
      (await fgaClient.read({ user: `space:${spaceId}`, relation: 'space', object: `page:${pageId}` })).tuples?.length ?? 0
    expect(await linkedTo(parent, source), 'linked to the source before the move').toBeGreaterThan(0)

    const res = await bulkMovePages(db, fgaClient, app.searchDriver, {
      spaceId: source, targetSpaceId: dest, pageIds: [parent], userId: CALLER,
    })
    expect(res).toMatchObject({ moved: 1, skipped: 0 })
    expect(await spaceOf(parent)).toBe(dest)
    expect(await spaceOf(child.id), 'the subtree came along').toBe(dest)
    expect(await linkedTo(parent, dest), 'the root is linked to the destination').toBeGreaterThan(0)
    expect(await linkedTo(parent, source), 'and no longer to the source').toBe(0)
    expect(await linkedTo(child.id, dest), 'the child is linked to the destination').toBeGreaterThan(0)
  })

  it('selecting a parent and its child does not flatten the hierarchy', async () => {
    // Select-all on the flat Pages tab picks both. Moving the child on its own would put it at the root.
    const parent = await mkPage('flat-parent')
    const child = await createPage(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId: source, userId: CALLER, title: 'flat-child', parentId: parent })
    ids.push(child.id)

    const res = await bulkMovePages(db, fgaClient, app.searchDriver, {
      spaceId: source, targetSpaceId: dest, pageIds: [parent, child.id], userId: CALLER,
    })
    expect(res.moved, 'one move; the child came with its parent').toBe(1)
    expect(res.results.find((r) => r.id === child.id)).toMatchObject({ ok: true, movedWithAncestor: true })
    const [row] = await db.sql<{ parent_id: string | null }[]>`SELECT parent_id FROM pages WHERE id = ${child.id}`
    expect(row?.parent_id, 'the child is still under its parent').toBe(parent)
    expect(await spaceOf(child.id)).toBe(dest)
  })

  it('an ancestor skips a level and still carries its descendant', async () => {
    // The parent chain is read from the database: with P > M > C and only P and C selected, C must
    // still be found under P.
    const p1 = await mkPage('gap-P')
    const mid = await createPage(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId: source, userId: CALLER, title: 'gap-M', parentId: p1 })
    const leaf = await createPage(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId: source, userId: CALLER, title: 'gap-C', parentId: mid.id })
    ids.push(mid.id, leaf.id)

    const res = await bulkMovePages(db, fgaClient, app.searchDriver, {
      spaceId: source, targetSpaceId: dest, pageIds: [p1, leaf.id], userId: CALLER,   // M deliberately not selected
    })
    expect(res.moved, 'only the ancestor is a move of its own').toBe(1)
    expect(res.results.find((r) => r.id === leaf.id)).toMatchObject({ ok: true, movedWithAncestor: true })
    const [row] = await db.sql<{ parent_id: string | null }[]>`SELECT parent_id FROM pages WHERE id = ${leaf.id}`
    expect(row?.parent_id, 'still under the unselected middle page').toBe(mid.id)
    expect(await spaceOf(leaf.id)).toBe(dest)
  })

  it('a descendant is not reported ok when its ancestor could not move', async () => {
    const p2 = await createPage(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId: source, userId: OTHER, title: 'stuck-P' })
    const kid = await createPage(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId: source, userId: OTHER, title: 'stuck-C', parentId: p2.id })
    ids.push(p2.id, kid.id)
    // OTHER owns them and they are drafts, so the caller's space inheritance never reaches them.
    expect(await check(fgaClient, `user:${CALLER}`, 'manage', { type: 'page', id: p2.id }), 'the caller cannot move the parent').toBe(false)

    const res = await bulkMovePages(db, fgaClient, app.searchDriver, {
      spaceId: source, targetSpaceId: dest, pageIds: [p2.id, kid.id], userId: CALLER,
    })
    expect(res.moved).toBe(0)
    expect(res.results.find((r) => r.id === kid.id), 'the descendant did not move, so it is not ok')
      .toMatchObject({ ok: false })
    expect(await spaceOf(kid.id), 'and the document agrees').toBe(source)
  })

  it('the space home cannot be moved out of its space', async () => {
    const home = await mkPage('the-home')
    await adminPool`UPDATE spaces SET home_page_id = ${home} WHERE id = ${source}`
    try {
      const res = await bulkMovePages(db, fgaClient, app.searchDriver, {
        spaceId: source, targetSpaceId: dest, pageIds: [home], userId: CALLER,
      })
      expect(res.results[0], 'refused with its own reason, not a permission one').toMatchObject({ ok: false, reason: 'space_home' })
      // Otherwise spaces.home_page_id would point at a page in another space.
      expect(await spaceOf(home), 'the home stayed put').toBe(source)
    } finally {
      await adminPool`UPDATE spaces SET home_page_id = NULL WHERE id = ${source}`
    }
  })

  it('reports partial success, and an absent id reports what a forbidden one would', async () => {
    const ok = await mkPage('move-ok')
    const res = await bulkMovePages(db, fgaClient, app.searchDriver, {
      spaceId: source, targetSpaceId: dest, pageIds: [ok, '00000000-0000-0000-0000-000000000000'], userId: CALLER,
    })
    expect(res.moved).toBe(1)
    expect(res.results.find((r) => r.id !== ok), 'uniform reason').toMatchObject({ ok: false, reason: 'not_found' })
    expect(await spaceOf(ok)).toBe(dest)
  })

  it('a page in another space is not moved through this space', async () => {
    const elsewhere = await mkPage('move-elsewhere', dest)
    const res = await bulkMovePages(db, fgaClient, app.searchDriver, {
      spaceId: source, targetSpaceId: dest, pageIds: [elsewhere], userId: CALLER,
    })
    expect(res.results[0]).toMatchObject({ ok: false, reason: 'not_found' })
  })

  it("another tenant's space is refused with the same 404", async () => {
    // The FGA store is shared across tenants, so the relation check alone passes here. The
    // tenant-scoped lookup must refuse it with the same 404 as any unreachable destination.
    const other = `tenant_bm_${Date.now().toString(36)}`
    await adminPool`INSERT INTO tenants (id, slug, plan) VALUES (${other}, ${other}, 'free')`
    await adminPool`INSERT INTO spaces (id, tenant_id, name) VALUES ('bm-cross-space', ${other}, 'Elsewhere')`
    await writeTuples(fgaClient, [{ user: `user:${CALLER}`, relation: 'manager', object: 'space:bm-cross-space' }]).catch(() => {})
    try {
      expect(await check(fgaClient, `user:${CALLER}`, 'manage', { type: 'space', id: 'bm-cross-space' }),
        'FGA alone would let this through').toBe(true)
      const p = await mkPage('move-cross-tenant')
      await expect(bulkMovePages(db, fgaClient, app.searchDriver, {
        spaceId: source, targetSpaceId: 'bm-cross-space', pageIds: [p], userId: CALLER,
      })).rejects.toMatchObject({ statusCode: 404 })
      expect(await spaceOf(p), 'nothing moved').toBe(source)
    } finally {
      await deleteTuples(fgaClient, [{ user: `user:${CALLER}`, relation: 'manager', object: 'space:bm-cross-space' }]).catch(() => {})
      await adminPool`DELETE FROM search_outbox WHERE tenant_id = ${other}`.catch(() => {})
      await adminPool`DELETE FROM audit_outbox WHERE tenant_id = ${other}`.catch(() => {})
      await adminPool`DELETE FROM audit_log WHERE tenant_id = ${other}`.catch(() => {})
      await adminPool`DELETE FROM spaces WHERE tenant_id = ${other}`.catch(() => {})
      await adminPool`DELETE FROM tenants WHERE id = ${other}`.catch(() => {})
    }
  })

  it('a caller who cannot view the source space gets a uniform 404 for the whole request', async () => {
    await expect(bulkMovePages(db, fgaClient, app.searchDriver, {
      spaceId: source, targetSpaceId: dest, pageIds: [], userId: 'bulk-move-stranger',
    })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('refuses the current space as the destination, and enforces the cap', async () => {
    await expect(bulkMovePages(db, fgaClient, app.searchDriver, {
      spaceId: source, targetSpaceId: source, pageIds: [], userId: CALLER,
    })).rejects.toMatchObject({ statusCode: 400, reason: 'same_space' })

    const tooMany = Array.from({ length: BULK_MOVE_CAP + 1 }, (_, i) => `id-${i}`)
    await expect(bulkMovePages(db, fgaClient, app.searchDriver, {
      spaceId: source, targetSpaceId: dest, pageIds: tooMany, userId: CALLER,
    })).rejects.toMatchObject({ statusCode: 400, reason: 'too_many' })
  })
})
