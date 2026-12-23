import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import * as Y from 'yjs'
import IORedis from 'ioredis'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage } from '../routes/pages.js'
import { revertActorRun } from '../routes/revisions.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const valkey = new IORedis(TEST_VALKEY_URL)
const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)

const VANDAL = 'anon:deadbeef1234' // the pseudonymous guest actor format
const MOD = 'bulkrevert-moderator'     // space moderator only
const ED = 'bulkrevert-editor'         // plain space editor, refused

let tenant: Tenant
let db: TenantDb
let spaceId: string
let pageId: string
let authz: { user: string; relation: string; object: string }[] = []

const encode = (text: string) => {
  const d = new Y.Doc()
  d.getText('content').insert(0, text)
  return Buffer.from(Y.encodeStateAsUpdate(d))
}

// Insert a revision with a chosen author and time, and move the page's live state to match.
let clock = Date.now() - 60_000
async function addRevision(text: string, createdBy: string): Promise<string> {
  const buf = encode(text)
  clock += 1000
  await adminPool`UPDATE pages SET ydoc = ${buf}, published_md = ${text} WHERE id = ${pageId}`
  const [{ id }] = await adminPool<[{ id: string }]>`
    INSERT INTO revisions (tenant_id, page_id, ydoc, title, created_by, created_at)
    VALUES (${tenant.id}, ${pageId}, ${buf}, 'revert-author', ${createdBy}, ${new Date(clock)})
    RETURNING id
  `
  return id
}

const listRevs = () => adminPool<{ id: string; created_by: string | null }[]>`
  SELECT id, created_by FROM revisions WHERE page_id = ${pageId} ORDER BY created_at DESC`

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'revert-author-space' })
  spaceId = space.id
  const page = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'revert-author' })
  pageId = page.id
  authz = [
    // Moderator rights need the page#space link. publish writes it, and a draft from createPage lacks it.
    { user: `space:${spaceId}`, relation: 'space', object: `page:${pageId}` },
    { user: `user:${MOD}`, relation: 'moderator', object: `space:${spaceId}` },
    { user: `user:${ED}`, relation: 'editor_member', object: `space:${spaceId}` },
  ]
  await writeTuples(fgaClient, authz)
})

afterAll(async () => {
  await deleteTuples(fgaClient, authz).catch(() => {})
  await adminPool`DELETE FROM notifications WHERE event_id IN (SELECT id FROM feed_events WHERE page_id = ${pageId})`.catch(() => {})
  await adminPool`DELETE FROM feed_events WHERE page_id = ${pageId}`.catch(() => {})
  await adminPool`DELETE FROM revisions WHERE page_id = ${pageId}`
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end()
  await valkey.quit()
  await adminPool.end()
})

describe('revertActorRun', () => {
  it('reverts the latest run in one restore attributed to the moderator', async () => {
    const baseId = await addRevision('clean text by alice', 'user:alice')
    await addRevision('VANDALISED once', VANDAL)
    await addRevision('VANDALISED twice', VANDAL)

    const res = await revertActorRun(db, fgaClient, valkey, storage, {
      tenantId: tenant.id, pageId, actor: VANDAL, userId: MOD, plan: tenant.plan,
    })
    expect(res.restoredToRevisionId).toBe(baseId)
    expect(res.revertedCount).toBe(2)

    // The prose is exactly the pre-run version.
    const [page] = await adminPool<[{ published_md: string | null }]>`SELECT published_md FROM pages WHERE id = ${pageId}`
    expect(page.published_md).toBe('clean text by alice')

    // Nothing was deleted: base, two vandal revisions and one restore.
    const revs = await listRevs()
    expect(revs.length).toBe(4)
    expect(revs[0]!.created_by).toBe(`user:${MOD}`)
    expect(revs.filter((r) => r.created_by === VANDAL).length).toBe(2)

    // The feed event is written in the same transaction, with the moderator as actor.
    const evs = await adminPool<{ actor: string }[]>`
      SELECT actor FROM feed_events WHERE page_id = ${pageId} AND event_type = 'page.restored'`
    expect(evs.some((e) => e.actor === `user:${MOD}`)).toBe(true)
  })

  it("409 'not-latest' when someone else published after the actor", async () => {
    // A vandal edit under a later legitimate fix cannot be reverted in one click.
    await addRevision('VANDALISED again', VANDAL)
    await addRevision('fixed by bob', 'user:bob')
    await expect(revertActorRun(db, fgaClient, valkey, storage, {
      tenantId: tenant.id, pageId, actor: VANDAL, userId: MOD, plan: tenant.plan,
    })).rejects.toMatchObject({ statusCode: 409, reason: 'not-latest' })
    // Nothing changed.
    const [page] = await adminPool<[{ published_md: string | null }]>`SELECT published_md FROM pages WHERE id = ${pageId}`
    expect(page.published_md).toBe('fixed by bob')
  })

  it("409 'not-a-run' when the latest run is a single revision", async () => {
    await adminPool`DELETE FROM revisions WHERE page_id = ${pageId}`
    await addRevision('clean text by alice', 'user:alice')
    await addRevision('VANDALISED once only', VANDAL)
    await expect(revertActorRun(db, fgaClient, valkey, storage, {
      tenantId: tenant.id, pageId, actor: VANDAL, userId: MOD, plan: tenant.plan,
    })).rejects.toMatchObject({ statusCode: 409, reason: 'not-a-run' })
    // Nothing changed. A single edit uses the ordinary restore.
    const [page] = await adminPool<[{ published_md: string | null }]>`SELECT published_md FROM pages WHERE id = ${pageId}`
    expect(page.published_md).toBe('VANDALISED once only')
  })

  it("409 'no-baseline' when the actor's run covers every visible revision", async () => {
    await adminPool`DELETE FROM revisions WHERE page_id = ${pageId}`
    await addRevision('vandal owns all history', VANDAL)
    await addRevision('vandal owns all history 2', VANDAL) // a run of 2+ revisions with no baseline beneath
    await expect(revertActorRun(db, fgaClient, valkey, storage, {
      tenantId: tenant.id, pageId, actor: VANDAL, userId: MOD, plan: tenant.plan,
    })).rejects.toMatchObject({ statusCode: 409, reason: 'no-baseline' })
  })

  it("409 'no-revisions' when there is nothing to revert", async () => {
    await adminPool`DELETE FROM revisions WHERE page_id = ${pageId}`
    await expect(revertActorRun(db, fgaClient, valkey, storage, {
      tenantId: tenant.id, pageId, actor: VANDAL, userId: MOD, plan: tenant.plan,
    })).rejects.toMatchObject({ statusCode: 409, reason: 'no-revisions' })
  })

  it('requires moderate or manage', async () => {
    await addRevision('clean', 'user:alice')
    await addRevision('VANDALISED', VANDAL)
    await addRevision('VANDALISED more', VANDAL) // 2+ revisions make a run
    await expect(revertActorRun(db, fgaClient, valkey, storage, {
      tenantId: tenant.id, pageId, actor: VANDAL, userId: ED, plan: tenant.plan,
    })).rejects.toMatchObject({ statusCode: 403 })
    // A manager without the moderator role also passes.
    const res = await revertActorRun(db, fgaClient, valkey, storage, {
      tenantId: tenant.id, pageId, actor: VANDAL, userId: 'dev-user', plan: tenant.plan,
    })
    expect(res.revertedCount).toBe(2)
  })
})
