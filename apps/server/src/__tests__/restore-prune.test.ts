// Restore copies the target revision into a new one, so the prune trigger deleting the source
// (the oldest revision on a page at the cap) cannot lose the restored content.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { createSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import { restoreRevision } from '../routes/revisions.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const KEEP = 200 // must match migration 027
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'pro', isolation: 'logical' }) as Tenant
const ydocOf = (text: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, text); return d })()))
const TARGET = '# Target\n\nthe old content to restore\n'
const CURRENT = '# Current\n\ndifferent live content\n'

let app: FastifyInstance
let db: TenantDb
let spaceId: string
let pageId: string

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  const space = await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'pro', name: 'restore-prune-space' })
  spaceId = space.id
  const page = await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'Restore Prune' })
  pageId = page.id
  // Current live ydoc = different content, so restore actually changes the page.
  await admin`UPDATE pages SET ydoc = ${ydocOf(CURRENT)} WHERE id = ${pageId}`
}, 30_000)

afterAll(async () => {
  await app.searchDriver.deleteDoc(pageId).catch(() => {})
  await admin`DELETE FROM revisions WHERE page_id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM search_outbox WHERE page_id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${spaceId}`.catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 30_000)

describe('restore survives pruning of the source revision', () => {
  it('restores the oldest revision on a page at the 200 cap', async () => {
    // Fill to exactly KEEP with the target as the oldest, so the next insert prunes it.
    const [target] = await admin<[{ id: string }]>`
      INSERT INTO revisions (tenant_id, page_id, ydoc, title, created_by, created_at)
      VALUES (${TENANT}, ${pageId}, ${ydocOf(TARGET)}, 'Target', 'user:dev-user', now())
      RETURNING id`
    for (let i = 1; i < KEEP; i++) {
      await admin`
        INSERT INTO revisions (tenant_id, page_id, ydoc, title, created_at)
        VALUES (${TENANT}, ${pageId}, ${ydocOf('filler ' + i)}, ${'f' + i}, now() + (${i} || ' seconds')::interval)`
    }
    const [{ n: before }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM revisions WHERE page_id = ${pageId}`
    expect(before).toBe(KEEP) // at the cap, and the target is the oldest

    // The restore's insert makes 201, so the trigger prunes the target itself.
    await restoreRevision(db, fgaClient, app.valkey, app.storageDriver, { tenantId: TENANT, pageId, revId: target.id, userId: 'dev-user', plan: 'pro' })

    // Published content is the restored target.
    const [pg] = await admin<[{ published_md: string; published_revision_id: string | null }]>`
      SELECT published_md, published_revision_id FROM pages WHERE id = ${pageId}`
    expect(pg.published_md).toBe(TARGET)

    // It points at the new revision.
    expect(pg.published_revision_id).not.toBe(target.id)
    const [{ n: newRevExists }] = await admin<[{ n: number }]>`
      SELECT count(*)::int AS n FROM revisions WHERE id = ${pg.published_revision_id!} AND page_id = ${pageId}`
    expect(newRevExists).toBe(1)

    // The target row was pruned.
    const [{ n: targetGone }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM revisions WHERE id = ${target.id}`
    expect(targetGone).toBe(0)

    // Still exactly at the cap.
    const [{ n: after }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM revisions WHERE page_id = ${pageId}`
    expect(after).toBe(KEEP)
  }, 30_000)
})
