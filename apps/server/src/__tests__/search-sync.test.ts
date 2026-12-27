import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { runSearchSync } from '../search-sync.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const SPACE = 'syncsync-space'
// Three pages, each enqueued once.
const STAMP = Date.now().toString(36)
const PAGES = [0, 1, 2].map((i) => ({ id: `search-sync-page-${i}-${STAMP}`, token: `syncbody${i}${STAMP}` }))

const fgaFixture = [
  { user: `tenant:${TENANT}`, relation: 'tenant', object: `space:${SPACE}` },
  ...PAGES.map((p) => ({ user: `space:${SPACE}`, relation: 'space', object: `page:${p.id}` })),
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
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${SPACE}, ${TENANT}, 'Sync Space') ON CONFLICT (id) DO NOTHING`
  for (const p of PAGES) {
    const body = `# Sync Page\n\n${p.token} 京都の本文\n`
    await admin`INSERT INTO pages (id, tenant_id, space_id, title, ydoc, published_md)
                VALUES (${p.id}, ${TENANT}, ${SPACE}, 'Sync Page', ${ydoc(body)}, ${body})
                ON CONFLICT (id) DO NOTHING`
  }
  // One tuple at a time: OpenFGA rejects a whole batch if any tuple exists, and a killed run can leave
  // them behind.
  for (const tuple of fgaFixture) {
    await writeTuples(fgaClient, [tuple]).catch(() => { /* already there: a prior run's leftover */ })
  }
  // Simulate a backlog from while Meilisearch was down.
  for (const p of PAGES) {
    await admin`INSERT INTO search_outbox (tenant_id, page_id, operation) VALUES (${TENANT}, ${p.id}, 'upsert')`
  }
})

afterAll(async () => {
  for (const p of PAGES) await app.searchDriver.deleteDoc(p.id).catch(() => {})
  await deleteTuples(fgaClient, fgaFixture).catch(() => {})
  for (const p of PAGES) await admin`DELETE FROM search_outbox WHERE page_id = ${p.id}`.catch(() => {})
  for (const p of PAGES) await admin`DELETE FROM pages WHERE id = ${p.id}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${SPACE}`.catch(() => {})
  await app.close()
  await admin.end()
  await pool.end()
})

// The drain waits for Meilisearch to apply each document, which can exceed the default 5s timeout when
// other suites load it, and duration is irrelevant to this test.
const BUDGET = 30_000

describe('search:sync CLI drain (runSearchSync)', () => {
  it('drains the accumulated rows, returns the count, and reflects them in Meili', async () => {
    // Before: the body terms are not searchable.
    for (const p of PAGES) expect(await search(p.token)).not.toContain(p.id)
    const [{ n: pending }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM search_outbox WHERE page_id = ANY(${PAGES.map((p) => p.id)})`
    expect(pending).toBe(PAGES.length)

    // Run the CLI's drain loop.
    const { processed } = await runSearchSync(app.searchDriver)
    expect(processed).toBeGreaterThanOrEqual(PAGES.length) // at least our rows

    // After: every body term is searchable
    for (const p of PAGES) expect(await search(p.token)).toContain(p.id)
    // and our rows were consumed.
    const [{ n: left }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM search_outbox WHERE page_id = ANY(${PAGES.map((p) => p.id)})`
    expect(left).toBe(0)
  }, BUDGET)

  it('is a no-op on a clean queue', async () => {
    // A clean queue reports zero for all three counts. The test empties the queue itself so it does not
    // depend on the previous test.
    await runSearchSync(app.searchDriver)
    expect(await runSearchSync(app.searchDriver)).toEqual({ processed: 0, failed: 0, dropped: 0, causes: new Map() })
  }, BUDGET)
})
