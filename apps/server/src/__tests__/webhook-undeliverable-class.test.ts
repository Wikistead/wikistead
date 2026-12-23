// For these three events the operation itself destroys the answer the drain would check, so they are
// settled when the event is written.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, readObjectTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, setPagePrivate, movePage } from '../routes/pages.js'
import { createShareLink } from '../routes/share-links.js'
import { claimOrphanDraft } from '../routes/orphan-drafts.js'
import { drainWebhookOutbox, createWebhook } from '../routes/webhooks.js'
import { buildApp } from '../app.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
let tenant: Tenant, db: TenantDb, spaceId: string, hookId: string, app: FastifyInstance

interface Row { id: string; event_type: string; settled_disposition: string | null; attempts: number }
// The blocked hook's failure counter only moves when a POST was attempted, which separates delivery
// from suppression or retry.
async function hookFailures(): Promise<number> {
  const [h] = await admin<{ failure_count: number }[]>`SELECT failure_count FROM webhooks WHERE id = ${hookId}`
  return h!.failure_count
}

const rowsFor = (type: string) =>
  admin<Row[]>`SELECT id, event_type, settled_disposition, attempts FROM webhook_outbox
               WHERE tenant_id = ${tenant.id} AND event_type = ${type}`

// `emit` hands events to the bridge through a resolved promise.
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 25)) }

/** A published page linked to its space, without a private marker. */
async function visiblePage(title: string): Promise<string> {
  const id = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title })).id
  await admin`UPDATE pages SET published_at = now() WHERE id = ${id}`
  await writeTuples(fgaClient, [{ user: `space:${spaceId}`, relation: 'space', object: `page:${id}` }])
  return id
}

/** An unpublished draft with no `page#space` link. */
async function draftPage(title: string): Promise<string> {
  return (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title })).id
}

beforeAll(async () => {
  // The bridge subscribes to the event bus inside `buildApp`, so the app must be built.
  app = await buildApp()
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'gundeliv-space' })).id
  // An SSRF-blocked hook: a delivered row fails and keeps attempts = 1, while a suppressed row is deleted.
  // Without a hook both would end with the row gone.
  hookId = (await createWebhook(db, { tenantId: tenant.id, plan: 'business', userId: 'dev-user', url: 'https://127.0.0.1/blocked-undeliverable', eventFilter: null })).id
  await admin`DELETE FROM webhook_outbox`
}, 120_000)

afterAll(async () => {
  await admin`DELETE FROM webhooks WHERE id = ${hookId}`.catch(() => {})
  await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}`.catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await app.close(); await db.release(); await pool.end(); await admin.end()
}, 120_000)

// An orphan draft never has a `page#space` tuple, so the gate would always answer `not-ready`. The
// event is written without the page id so it is not gated.
describe('an orphan-draft claim', () => {
  it('is written without the page id and delivered', async () => {
    await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}`
    // An unpublished draft with every grant removed, as a departed author leaves it, which is what
    // `isOrphanPage` looks for.
    const pageId = (await createPage(db, fgaClient, driver, {
      tenantId: tenant.id, spaceId, userId: 'dev-user', title: `kundeliv orphan draft ${Date.now()}`,
    })).id
    const grants = await readObjectTuples(fgaClient, `page:${pageId}`)
    expect(grants.length, 'draft should start with a creator grant').toBeGreaterThan(0)
    await deleteTuples(fgaClient, grants.map((g) => ({ user: g.user!, relation: g.relation!, object: g.object! })))
    await claimOrphanDraft(db, fgaClient, { tenantId: tenant.id, pageId, adminSub: 'dev-user', plan: tenant.plan })
    await settle()
    const [row] = await rowsFor('orphan_draft.claimed')
    expect(row, 'orphan_draft.claimed not enqueued').toBeTruthy()
    const [stored] = await admin<{ payload: Record<string, unknown> }[]>`SELECT payload FROM webhook_outbox WHERE id = ${row!.id}`
    expect(stored!.payload, 'stored row should not contain pageId').not.toHaveProperty('pageId')
    expect(stored!.payload.actorId, 'actorId missing').toBeTruthy()

    const before = await hookFailures()
    await admin`UPDATE webhooks SET active = TRUE WHERE id = ${hookId}`
    expect(await drainWebhookOutbox(fgaClient)).toBeGreaterThan(0)
    // `handled` also counts retries. The hook's counter only moves on an attempted POST.
    expect(await hookFailures(), 'delivered despite the orphan draft').toBeGreaterThan(before)
  }, 120_000)
})

describe('a purge', () => {
  it('settles a visible page as deliver and delivers it', async () => {
    await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}`
    const pageId = await visiblePage('gundeliv purge visible')
    await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }) // permanent deletion (physicalDeletePage)
    await settle()
    const [row] = await rowsFor('page.deleted')
    expect(row, 'page.deleted not enqueued').toBeTruthy()
    expect(row!.settled_disposition, 'should settle before the tuples are removed').toBe('deliver')
    // `handled` also counts suppression and retries. The hook's counter only moves on an attempted POST.
    const before = await hookFailures()
    await admin`UPDATE webhooks SET active = TRUE WHERE id = ${hookId}`
    expect(await drainWebhookOutbox(fgaClient)).toBeGreaterThan(0)
    expect(await hookFailures(), 'delivered, not retried away').toBeGreaterThan(before)
  }, 120_000)

  it('settles a never-published draft as suppress', async () => {
    await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}`
    const pageId = await draftPage('gundeliv purge draft')
    await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }) // permanent deletion (physicalDeletePage)
    await settle()
    const [row] = await rowsFor('page.deleted')
    expect(row, 'row should be written').toBeTruthy()
    expect(row!.settled_disposition, 'should be suppress').toBe('suppress')
    await drainWebhookOutbox(fgaClient)
    const after = await rowsFor('page.deleted')
    expect(after.length, 'suppressed row should be deleted').toBe(0)
  }, 120_000)
})

describe('a move into a private folder', () => {
  it('settles the moved page and its revoked links before the move', async () => {
    // The move has already been applied when the privacy step runs, so the caller settles first.
    await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}`
    const folder = await visiblePage('gundeliv move folder')
    const moving = await visiblePage('gundeliv moving page')
    await createShareLink(db, fgaClient, {
      tenantId: tenant.id, plan: 'business', userId: 'dev-user',
      resource: { type: 'page', id: moving }, capability: 'view', expiresInSeconds: null,
    })
    await setPagePrivate(db, fgaClient, driver, { pageId: folder, tenantId: tenant.id, userId: 'dev-user' })
    await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}` // rows from the privatise
    await movePage(db, fgaClient, driver, { pageId: moving, userId: 'dev-user', parentId: folder, afterId: null })
    await settle()
    const moved = await rowsFor('page.moved')
    expect(moved.length, 'page.moved not enqueued').toBeGreaterThan(0)
    expect(moved[0]!.settled_disposition, 'should settle as deliver').toBe('deliver')
    const revoked = await rowsFor('share_link.revoked')
    expect(revoked.length, 'share_link.revoked not enqueued').toBeGreaterThan(0)
    for (const r of revoked) expect(r.settled_disposition, 'should settle as deliver').toBe('deliver')
  }, 180_000)

  it('does not settle a move between ordinary parents', async () => {
    // Only operations that destroy the answer are settled early. Others keep the delivery-time check.
    await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}`
    const a = await visiblePage('gundeliv ordinary parent')
    const moving = await visiblePage('gundeliv ordinary mover')
    await movePage(db, fgaClient, driver, { pageId: moving, userId: 'dev-user', parentId: a, afterId: null })
    await settle()
    const moved = await rowsFor('page.moved')
    expect(moved.length, 'page.moved not enqueued').toBeGreaterThan(0)
    expect(moved[0]!.settled_disposition, 'should not be settled').toBeNull()
  }, 180_000)
})

describe('privatising a page', () => {
  it('delivers page.made_private and the share_link.revoked events beside it', async () => {
    await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}`
    const pageId = await visiblePage('gundeliv privatise visible')
    await setPagePrivate(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user' })
    await settle()
    const [row] = await rowsFor('page.made_private')
    expect(row, 'page.made_private not enqueued').toBeTruthy()
    expect(row!.settled_disposition, 'should settle as deliver').toBe('deliver')
    const before = await hookFailures()
    await admin`UPDATE webhooks SET active = TRUE WHERE id = ${hookId}`
    await drainWebhookOutbox(fgaClient)
    expect(await hookFailures(), 'sent, not suppressed by its own marker').toBeGreaterThan(before)
  }, 120_000)

  it('settles the share_link.revoked events too', async () => {
    // Consumers mirroring access need these, and the private marker written just before would hide them.
    await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}`
    const pageId = await visiblePage('gundeliv privatise with a link')
    await createShareLink(db, fgaClient, {
      tenantId: tenant.id, plan: 'business', userId: 'dev-user',
      resource: { type: 'page', id: pageId }, capability: 'view', expiresInSeconds: null,
    })
    await setPagePrivate(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user' })
    await settle()
    const rows = await rowsFor('share_link.revoked')
    expect(rows.length, 'share_link.revoked not enqueued').toBeGreaterThan(0)
    for (const r of rows) expect(r.settled_disposition, 'should settle as deliver').toBe('deliver')
  }, 120_000)

  it('settles an already-hidden page as suppress', async () => {
    await admin`DELETE FROM webhook_outbox WHERE tenant_id = ${tenant.id}`
    const pageId = await draftPage('gundeliv privatise draft')
    await setPagePrivate(db, fgaClient, driver, { pageId, tenantId: tenant.id, userId: 'dev-user' })
    await settle()
    const [row] = await rowsFor('page.made_private')
    expect(row, 'row should be written').toBeTruthy()
    expect(row!.settled_disposition, 'should be suppress').toBe('suppress')
  }, 120_000)
})
