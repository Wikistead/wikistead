// The search outbox end to end: a collab-style enqueue, drainOutbox, then the body is searchable.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { drainOutbox } from '../search/index.js'
// Every drain is scoped to this page, so other suites' rows cannot affect the results.
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const SPACE = 'obx-space'
const PAGE = 'outbox-drain-page'
const TOKEN = `obxbody${Date.now().toString(36)}` // unique, so old Meilisearch documents do not match
// Own space, because other test files delete the shared fixtures.
const fgaFixture = [
  { user: `tenant:${TENANT}`, relation: 'tenant', object: `space:${SPACE}` },
  { user: `space:${SPACE}`, relation: 'space', object: `page:${PAGE}` },
]

const ydoc = (text: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, text); return d })()))
let app: FastifyInstance

const search = async (q: string) => {
  const res = await app.inject({ method: 'GET', url: `/search?q=${encodeURIComponent(q)}`, headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' } })
  return (res.json() as { results: { id: string }[] }).results.map((h) => h.id)
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${SPACE}, ${TENANT}, 'Outbox Space') ON CONFLICT (id) DO NOTHING`
  // Search indexes published_md, so the fixture is a published page.
  const body = `# Plain Title\n\n${TOKEN} 東京都庁の本文\n`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title, ydoc, published_md)
              VALUES (${PAGE}, ${TENANT}, ${SPACE}, 'Plain Title', ${ydoc(body)}, ${body})
              ON CONFLICT (id) DO NOTHING`
  await writeTuples(fgaClient, fgaFixture)
  // Enqueue an 'upsert' without processing it, as publish does.
  await admin`INSERT INTO search_outbox (tenant_id, page_id, operation) VALUES (${TENANT}, ${PAGE}, 'upsert')`
})

afterAll(async () => {
  await app.searchDriver.deleteDoc(PAGE).catch(() => {})
  await deleteTuples(fgaClient, fgaFixture).catch(() => {})
  await admin`DELETE FROM search_outbox WHERE page_id = ${PAGE}`.catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${PAGE}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${SPACE}`.catch(() => {})
  await app.close()
  await admin.end()
  await pool.end()
})

describe('search outbox drain (collab body → full-text)', () => {
  it('a body-only term becomes searchable only after the outbox is drained', async () => {
    expect(await search(TOKEN)).not.toContain(PAGE)

    const processed = await drainOutbox(app.searchDriver, { pageId: PAGE })
    expect(processed).toBeGreaterThan(0)

    // The term finds the page through the search route.
    expect(await search(TOKEN)).toContain(PAGE)
    // The row was consumed.
    const [{ n }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM search_outbox WHERE page_id = ${PAGE}`
    expect(n).toBe(0)
  })

  it('drainOutbox is idempotent on an empty queue (no rows → 0 processed)', async () => {
    expect(await drainOutbox(app.searchDriver, { pageId: PAGE })).toBe(0)
  })

  it('a page-scoped drain leaves another page\'s row alone', async () => {
    const other = `obx-other-${Date.now().toString(36)}`
    await admin`INSERT INTO search_outbox (tenant_id, page_id, operation) VALUES (${TENANT}, ${other}, 'upsert')`
    try {
      expect(await drainOutbox(app.searchDriver, { pageId: PAGE }), 'not mine, not touched').toBe(0)
      const [{ n }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM search_outbox WHERE page_id = ${other}`
      expect(n, 'the neighbour row is still queued').toBe(1)
    } finally {
      await admin`DELETE FROM search_outbox WHERE page_id = ${other}`.catch(() => {})
    }
  })

  // The claim path without extra delay (search and audit). The webhook tests cover the other one.
  it('skips a fresh claim and re-claims one older than OUTBOX_STALE_CLAIM', async () => {
    await admin`DELETE FROM search_outbox WHERE page_id = ${PAGE}`
    await admin`INSERT INTO search_outbox (tenant_id, page_id, operation) VALUES (${TENANT}, ${PAGE}, 'upsert')`

    // Another worker's fresh claim must not be taken.
    await admin`UPDATE search_outbox SET claimed_at = now() WHERE page_id = ${PAGE}`
    expect(await drainOutbox(app.searchDriver, { pageId: PAGE }), 'a freshly claimed row is left alone').toBe(0)
    const [{ n: still }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM search_outbox WHERE page_id = ${PAGE}`
    expect(still).toBe(1)

    // An older claim is reclaimed. The age is a fixed 3 minutes, independent of the constant: a claim
    // that old is always past the window.
    await admin`UPDATE search_outbox SET claimed_at = now() - interval '3 minutes' WHERE page_id = ${PAGE}`
    expect(await drainOutbox(app.searchDriver, { pageId: PAGE }), 'a stale claim is re-claimed').toBeGreaterThan(0)
    const [{ n: gone }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM search_outbox WHERE page_id = ${PAGE}`
    expect(gone).toBe(0)
  })
})
