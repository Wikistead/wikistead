// Needs the full stack: Postgres, OpenFGA, Meilisearch.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { drainOutbox } from '../search/index.js'
import { createSpace } from '../routes/spaces.js'
import { createPage, publishPage, getPublished, getPage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
// Two dissimilar tokens: Meili typo tolerance would cross-match 1-char variants.
const T1 = `wikipublishone${Date.now().toString(36)}`
const T2 = `zebrarestoretwo${Date.now().toString(36)}`
// Simulate a collab draft save: persist ydoc and set the unpublished flag (the cheap
// sidebar-badge flag that storeYdoc sets true on every draft save).
const setDraft = (pageId: string, text: string) =>
  admin`UPDATE pages SET ydoc = ${Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, text); return d })()))}, has_unpublished_changes = true WHERE id = ${pageId}`

let app: FastifyInstance
let db: TenantDb
let spaceId: string
let pageId: string

const search = async (q: string) => {
  const res = await app.inject({ method: 'GET', url: `/search?q=${encodeURIComponent(q)}`, headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' } })
  return (res.json() as { results: { id: string }[] }).results.map((h) => h.id)
}
// Drain until this page has nothing pending: one drain claims only the 50 oldest rows in the database.
const drainAndSearch = async (q: string) => {
  for (let i = 0; i < 20; i++) {
    const [{ n }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM search_outbox WHERE page_id = ${pageId}`
    if (n === 0) break
    await drainOutbox(app.searchDriver, { pageId })
  }
  return search(q)
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  const space = await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: 'publish-test-space' })
  spaceId = space.id
  const page = await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'Publish Test' })
  pageId = page.id
  await setDraft(pageId, `# Publish Test\n\n${T1} 東京都庁\n`) // draft body, not yet published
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

describe('draft/publish editing model', () => {
  it('a draft body is not published or searchable until publish', async () => {
    const pub = await getPublished(db, fgaClient, { pageId, subject: 'user:dev-user' })
    expect(pub.publishedMd).toBeNull()
    expect(pub.hasUnpublishedChanges).toBe(true) // draft has content, nothing published
    // the sidebar badge flag agrees
    expect((await getPage(db, fgaClient, { pageId, userId: 'dev-user' })).hasUnpublishedChanges).toBe(true)
    expect(await drainAndSearch(T1)).not.toContain(pageId) // body not indexed pre-publish
  })

  it('publish promotes the draft to published content, searchable body and a revision', async () => {
    await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId, subject: 'user:dev-user', createdBy: 'user:dev-user' })
    const pub = await getPublished(db, fgaClient, { pageId, subject: 'user:dev-user' })
    expect(pub.publishedMd).toContain(T1)
    expect(pub.hasUnpublishedChanges).toBe(false) // draft == published
    // publish cleared the cheap badge flag too
    expect((await getPage(db, fgaClient, { pageId, userId: 'dev-user' })).hasUnpublishedChanges).toBe(false)
    expect(await drainAndSearch(T1)).toContain(pageId)
    const [{ n }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM revisions WHERE page_id = ${pageId}`
    expect(n).toBe(1) // one revision per publish
  })

  it('publishing with no changes is a no-op and adds no revision', async () => {
    // The server enforces this. The UI only disables the button.
    const [{ n: before }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM revisions WHERE page_id = ${pageId}`
    const res = await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId, subject: 'user:dev-user', createdBy: 'user:dev-user' })
    expect(res.noop).toBe(true)
    const [{ n: after }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM revisions WHERE page_id = ${pageId}`
    expect(after).toBe(before)
  })

  // 15s: two Meilisearch round trips can exceed the default 5s under load.
  it('editing the draft changes neither published version nor search until publish', { timeout: 15_000 }, async () => {
    await setDraft(pageId, `# Publish Test\n\n${T2} 新しい本文\n`) // new draft content
    const pub = await getPublished(db, fgaClient, { pageId, subject: 'user:dev-user' })
    expect(pub.hasUnpublishedChanges).toBe(true)
    expect(pub.publishedMd).toContain(T1)      // still the old published body
    expect(pub.publishedMd).not.toContain(T2)
    // search still reflects the published version
    expect(await drainAndSearch(T2)).not.toContain(pageId)
    expect(await search(T1)).toContain(pageId)

    // the next publish promotes the new content
    await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId, subject: 'user:dev-user', createdBy: 'user:dev-user' })
    const pub2 = await getPublished(db, fgaClient, { pageId, subject: 'user:dev-user' })
    expect(pub2.publishedMd).toContain(T2)
    expect(await drainAndSearch(T2)).toContain(pageId)
  })

  it('publish is edit-gated and refuses a user without edit (403)', async () => {
    await expect(publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId, subject: 'user:pub-rando-xyz', createdBy: 'user:pub-rando-xyz' }))
      .rejects.toMatchObject({ statusCode: 403 })
  })
})
