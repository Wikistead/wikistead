// Bulk page visibility. Each page goes through the same per-page `share` check as the single-page
// route. Pages the caller may not touch are skipped with the same reason as a missing page.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { check, fgaClient, writeTuples } from '@wikistead/authz'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, publishPage, setPagePrivate, bulkSetPageVisibility, BULK_VISIBILITY_CAP } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const CALLER = 'dev-user'          // space creator ⇒ manager ⇒ holds `share` on its pages
const OTHER = 'bulk-vis-other'     // owns a private page the caller must not be able to touch

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
let spaceId: string
const ids: string[] = []

async function mkPage(title: string, userId = CALLER): Promise<string> {
  const p = await createPage(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId, userId, title })
  ids.push(p.id)
  return p.id
}
const privateMarkers = async (id: string): Promise<string[]> => {
  const { tuples } = await fgaClient.read({ object: `page:${id}`, relation: 'private' })
  return (tuples ?? []).map((t) => t.key?.user ?? '').filter(Boolean).sort()
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  tenant = asTenant(TENANT)
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: CALLER, plan: tenant.plan, name: 'bulk-vis' })).id
}, 60_000)

afterAll(async () => {
  for (const id of ids) await deletePage(db, fgaClient, app.searchDriver, { pageId: id, userId: CALLER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId, userId: CALLER }).catch(() => {})
  await adminPool`DELETE FROM members WHERE sub = ${OTHER}`.catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 60_000)

describe('bulkSetPageVisibility', () => {
  it('makes allowed pages private and skips the rest unchanged', async () => {
    const a = await mkPage('vis-A')
    const b = await mkPage('vis-B')
    // C is OTHER's unpublished draft, which has no page#space tuple, so the caller cannot reach it.
    await writeTuples(fgaClient, [{ user: `user:${OTHER}`, relation: 'editor_member', object: `space:${spaceId}` }])
    const c = await mkPage('vis-C', OTHER)
    await setPagePrivate(db, fgaClient, app.searchDriver, { pageId: c, tenantId: tenant.id, userId: OTHER })
    const cBefore = await privateMarkers(c)

    const res = await bulkSetPageVisibility(db, fgaClient, app.searchDriver, {
      spaceId, pageIds: [a, b, c], makePrivate: true, tenantId: tenant.id, userId: CALLER,
    })
    expect(res.changed).toBe(2)
    expect(res.skipped).toBe(1)
    expect(res.results.find((r) => r.id === a)).toMatchObject({ ok: true })
    expect(res.results.find((r) => r.id === b)).toMatchObject({ ok: true })
    // a forbidden page reports the same reason as a missing one
    expect(res.results.find((r) => r.id === c)).toMatchObject({ ok: false, reason: 'not_found' })
    expect(await privateMarkers(c), 'the skipped page is unchanged').toEqual(cBefore)
  })

  it('writes the private marker as a pair, so a share-link guest cannot read a private page', async () => {
    const p = await mkPage('vis-pair')
    await bulkSetPageVisibility(db, fgaClient, app.searchDriver, {
      spaceId, pageIds: [p], makePrivate: true, tenantId: tenant.id, userId: CALLER,
    })
    // a lone `user:*` would leave share-link guests able to read the page
    expect(await privateMarkers(p)).toEqual(['share_link:*', 'user:*'])
  })

  it('clears private and reports a missing id as not_found', async () => {
    const p = await mkPage('vis-clear')
    await bulkSetPageVisibility(db, fgaClient, app.searchDriver, { spaceId, pageIds: [p], makePrivate: true, tenantId: tenant.id, userId: CALLER })
    expect(await privateMarkers(p)).toHaveLength(2)
    const res = await bulkSetPageVisibility(db, fgaClient, app.searchDriver, {
      spaceId, pageIds: [p, '00000000-0000-0000-0000-000000000000'], makePrivate: false, tenantId: tenant.id, userId: CALLER,
    })
    expect(res.changed).toBe(1)
    expect(res.results.find((r) => r.id !== p), 'missing id')
      .toMatchObject({ ok: false, reason: 'not_found' })
    expect(await privateMarkers(p), 'the marker pair is gone').toEqual([])
  })

  it('does not touch a page in another space', async () => {
    const other = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: CALLER, plan: tenant.plan, name: 'bulk-vis-elsewhere' })).id
    try {
      const p = await createPage(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId: other, userId: CALLER, title: 'elsewhere' })
      ids.push(p.id)
      const res = await bulkSetPageVisibility(db, fgaClient, app.searchDriver, {
        spaceId, pageIds: [p.id], makePrivate: true, tenantId: tenant.id, userId: CALLER,
      })
      expect(res.results[0]).toMatchObject({ ok: false, reason: 'not_found' })
      expect(await privateMarkers(p.id), 'untouched').toEqual([])
    } finally {
      await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId: other, userId: CALLER }).catch(() => {})
    }
  })

  it('returns 404 for the whole request when the caller cannot view the space', async () => {
    await expect(bulkSetPageVisibility(db, fgaClient, app.searchDriver, {
      spaceId, pageIds: [], makePrivate: true, tenantId: tenant.id, userId: 'bulk-vis-stranger',
    })).rejects.toMatchObject({ statusCode: 404 })
  })

  // `share_from_space` is `sharer from space but not private`, so the caller loses access to
  // someone else's page once it is private. The UI confirmation warns about this.
  it('locks the caller out after making someone else\'s published page private', async () => {
    const p = await createPage(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId, userId: OTHER, title: 'one-way' })
    ids.push(p.id)
    await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: p.id, subject: `user:${OTHER}`, createdBy: `user:${OTHER}` })
    expect(await check(fgaClient, `user:${CALLER}`, 'share', { type: 'page', id: p.id }), 'reachable via the space before').toBe(true)

    const set = await bulkSetPageVisibility(db, fgaClient, app.searchDriver, {
      spaceId, pageIds: [p.id], makePrivate: true, tenantId: tenant.id, userId: CALLER,
    })
    expect(set.changed).toBe(1)
    expect(await check(fgaClient, `user:${CALLER}`, 'share', { type: 'page', id: p.id }), 'no access after').toBe(false)

    const undo = await bulkSetPageVisibility(db, fgaClient, app.searchDriver, {
      spaceId, pageIds: [p.id], makePrivate: false, tenantId: tenant.id, userId: CALLER,
    })
    expect(undo.results[0]).toMatchObject({ ok: false, reason: 'not_found' })
    expect(await privateMarkers(p.id), 'still private').toHaveLength(2)
    // The owner can clear it, which also lets afterAll delete it as CALLER.
    const byOwner = await bulkSetPageVisibility(db, fgaClient, app.searchDriver, {
      spaceId, pageIds: [p.id], makePrivate: false, tenantId: tenant.id, userId: OTHER,
    })
    expect(byOwner.results[0]).toMatchObject({ ok: true })
  })

  // OpenFGA rejects a write of an existing tuple. That must not surface as a permission skip.
  it('reports a page already in the requested state as a no-op', async () => {
    const p = await mkPage('vis-idem')
    const first = await bulkSetPageVisibility(db, fgaClient, app.searchDriver, { spaceId, pageIds: [p], makePrivate: true, tenantId: tenant.id, userId: CALLER })
    expect(first).toMatchObject({ changed: 1, unchanged: 0, skipped: 0 })

    const again = await bulkSetPageVisibility(db, fgaClient, app.searchDriver, { spaceId, pageIds: [p], makePrivate: true, tenantId: tenant.id, userId: CALLER })
    expect(again).toMatchObject({ changed: 0, unchanged: 1, skipped: 0 })
    expect(again.results[0]).toMatchObject({ ok: true, noop: true })
    expect(await privateMarkers(p), 'the pair is intact').toEqual(['share_link:*', 'user:*'])

    const q = await mkPage('vis-idem-clear')
    const clear = await bulkSetPageVisibility(db, fgaClient, app.searchDriver, { spaceId, pageIds: [q], makePrivate: false, tenantId: tenant.id, userId: CALLER })
    expect(clear).toMatchObject({ changed: 0, unchanged: 1, skipped: 0 })
  })

  // The child inherits privacy from its parent, but its own marker must still be written so it
  // stays private if the parent is cleared later.
  it('writes its own marker on a child selected with its parent', async () => {
    const parent = await mkPage('vis-parent')
    const child = await createPage(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId, userId: CALLER, title: 'vis-child', parentId: parent })
    ids.push(child.id)

    const res = await bulkSetPageVisibility(db, fgaClient, app.searchDriver, {
      spaceId, pageIds: [parent, child.id], makePrivate: true, tenantId: tenant.id, userId: CALLER,
    })
    expect(res).toMatchObject({ changed: 2, unchanged: 0, skipped: 0 })
    expect(await privateMarkers(child.id), 'the child has its own pair').toEqual(['share_link:*', 'user:*'])

    await bulkSetPageVisibility(db, fgaClient, app.searchDriver, { spaceId, pageIds: [parent], makePrivate: false, tenantId: tenant.id, userId: CALLER })
    expect(await privateMarkers(child.id)).toEqual(['share_link:*', 'user:*'])
  })

  it('enforces the selection cap', async () => {
    const tooMany = Array.from({ length: BULK_VISIBILITY_CAP + 1 }, (_, i) => `id-${i}`)
    await expect(bulkSetPageVisibility(db, fgaClient, app.searchDriver, {
      spaceId, pageIds: tooMany, makePrivate: true, tenantId: tenant.id, userId: CALLER,
    })).rejects.toMatchObject({ statusCode: 400, reason: 'too_many' })
  })
})
