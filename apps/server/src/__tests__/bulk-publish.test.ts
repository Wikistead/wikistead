// Bulk page publish. Each page goes through the same per-page `publish` check as the single-page
// route. Pages the caller cannot publish are skipped and stay unpublished.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples } from '@wikistead/authz'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, setPagePrivate, bulkPublishPages, BULK_PUBLISH_CAP } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const CALLER = 'dev-user' // space creator ⇒ manager ⇒ may publish its pages
const OTHER = 'bulk-pub-other' // owns a private page the caller cannot publish
const STRANGER = 'bulk-pub-stranger' // no reach into the space

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
let spaceId: string
let otherSpaceId: string
const ids: string[] = []

// Save a draft body so publish has content to snapshot.
const setDraft = (pageId: string, text: string) =>
  adminPool`UPDATE pages SET ydoc = ${Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, text); return d })()))}, has_unpublished_changes = true WHERE id = ${pageId}`

async function mkDraft(title: string, userId = CALLER, space = spaceId): Promise<string> {
  const p = await createPage(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId: space, userId, title })
  ids.push(p.id)
  await setDraft(p.id, `# ${title}\n\nbody of ${title}\n`)
  return p.id
}
const publishedAt = async (id: string): Promise<Date | null> => {
  const [r] = await adminPool<[{ published_at: Date | null }?]>`SELECT published_at FROM pages WHERE id = ${id}`
  return r?.published_at ?? null
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  tenant = asTenant(TENANT)
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: CALLER, plan: tenant.plan, name: 'bulk-pub' })).id
  otherSpaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: CALLER, plan: tenant.plan, name: 'bulk-pub-other' })).id
}, 60_000)

afterAll(async () => {
  for (const id of ids) await deletePage(db, fgaClient, app.searchDriver, { pageId: id, userId: CALLER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId, userId: CALLER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId: otherSpaceId, userId: CALLER }).catch(() => {})
  await db.release()
  await app.close()
  await adminPool.end()
  await pool.end()
}, 60_000)

describe('bulkPublishPages', () => {
  it('publishes allowed pages and skips the rest unpublished', async () => {
    const a = await mkDraft('A')
    const b = await mkDraft('B')
    // C is OTHER's private page, which the caller cannot reach through the space.
    // OTHER needs space edit access to create it.
    await writeTuples(fgaClient, [{ user: `user:${OTHER}`, relation: 'editor_member', object: `space:${spaceId}` }])
    const c = await mkDraft('C', OTHER)
    await setPagePrivate(db, fgaClient, app.searchDriver, { pageId: c, tenantId: tenant.id, userId: OTHER })

    // a forbidden page reports the same 'not_found' as a missing id
    await expect(bulkPublishPages(db, fgaClient, app.searchDriver, app.storageDriver, { spaceId, pageIds: [c], userId: CALLER, plan: tenant.plan }))
      .resolves.toMatchObject({ published: 0, skipped: 1, results: [{ id: c, ok: false, reason: 'not_found' }] })
    expect(await publishedAt(c), 'the forbidden page is untouched').toBeNull()

    const res = await bulkPublishPages(db, fgaClient, app.searchDriver, app.storageDriver, { spaceId, pageIds: [a, b, c], userId: CALLER, plan: tenant.plan })
    expect(res.published).toBe(2)
    expect(res.skipped).toBe(1)
    expect(res.results.find((r) => r.id === a)).toMatchObject({ ok: true })
    expect(res.results.find((r) => r.id === b)).toMatchObject({ ok: true })
    expect(res.results.find((r) => r.id === c)).toMatchObject({ ok: false, reason: 'not_found' })
    expect(await publishedAt(a), 'the caller\'s page is published').not.toBeNull()
    expect(await publishedAt(b)).not.toBeNull()
    expect(await publishedAt(c), 'the forbidden page stays unpublished').toBeNull()
  })

  it('skips a page from another space as not_found', async () => {
    const mine = await mkDraft('scoped-mine')
    const elsewhere = await mkDraft('scoped-elsewhere', CALLER, otherSpaceId)
    const res = await bulkPublishPages(db, fgaClient, app.searchDriver, app.storageDriver, { spaceId, pageIds: [mine, elsewhere], userId: CALLER, plan: tenant.plan })
    expect(res.results.find((r) => r.id === elsewhere)).toMatchObject({ ok: false, reason: 'not_found' })
    expect(await publishedAt(elsewhere), 'untouched').toBeNull()
    expect(await publishedAt(mine)).not.toBeNull()
  })

  it('returns 404 when the caller cannot view the space', async () => {
    const p = await mkDraft('gate-probe')
    await expect(bulkPublishPages(db, fgaClient, app.searchDriver, app.storageDriver, { spaceId, pageIds: [p], userId: STRANGER, plan: tenant.plan }))
      .rejects.toMatchObject({ statusCode: 404 })
    expect(await publishedAt(p)).toBeNull()
  })

  it('enforces the selection cap', async () => {
    const tooMany = Array.from({ length: BULK_PUBLISH_CAP + 1 }, (_, i) => `p${i}`)
    await expect(bulkPublishPages(db, fgaClient, app.searchDriver, app.storageDriver, { spaceId, pageIds: tooMany, userId: CALLER, plan: tenant.plan }))
      .rejects.toMatchObject({ statusCode: 400, reason: 'too_many' })
  })
})
