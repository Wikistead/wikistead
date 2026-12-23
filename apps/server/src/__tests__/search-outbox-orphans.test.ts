// Rows for deleted tenants never succeed and are claimed first, so they would block every batch.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { LogicalSearchDriver, drainOutbox, lastDrainOutcome, type SearchDriver } from '../search/index.js'
import { runSearchSync } from '../search-sync.js'

// A store that rejects every write (e.g. Meilisearch down). A missing page is not a failure: the drain
// deletes the doc, which succeeds.
const refusingDriver = (real: SearchDriver): SearchDriver => ({
  ...real,
  ensureIndex: () => real.ensureIndex(),
  upsertDoc: async () => { throw new Error('the search store is unavailable') },
  deleteDoc: async () => { throw new Error('the search store is unavailable') },
}) as SearchDriver

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const GHOST_TENANT = `outboxorphans-ghost-${STAMP}` // inserted, given rows, then deleted
const SPACE = `outboxorphans-space-${STAMP}`
const LIVE_PAGE = `outboxorphans-live-${STAMP}`
const TOKEN = `outboxorphanstok${STAMP}`

// A row for a deleted tenant, inserted directly since enqueueOutbox needs a live tenant.
const orphanRow = async (pageId: string) =>
  (await admin<{ id: string }[]>`
    INSERT INTO search_outbox (tenant_id, page_id, operation) VALUES (${GHOST_TENANT}, ${pageId}, 'upsert') RETURNING id`)[0]!.id

beforeAll(async () => {
  await driver.ensureIndex()
  // Start from an empty queue.
  await admin`DELETE FROM search_outbox`
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${SPACE}, ${TENANT}, 'outboxorphans') ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title, published_md, published_at)
              VALUES (${LIVE_PAGE}, ${TENANT}, ${SPACE}, 'outboxorphans live', ${`body ${TOKEN}`}, now()) ON CONFLICT (id) DO NOTHING`
}, 180_000)

afterAll(async () => {
  await admin`DELETE FROM search_outbox WHERE tenant_id IN (${TENANT}, ${GHOST_TENANT})`.catch(() => {})
  await driver.deleteDoc(LIVE_PAGE).catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${LIVE_PAGE}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${SPACE}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${GHOST_TENANT}`.catch(() => {})
  await admin.end(); await pool.end()
}, 120_000)

const outboxCount = async (tenantId: string) =>
  (await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM search_outbox WHERE tenant_id = ${tenantId}`)[0].n

describe('a row whose tenant is gone leaves the queue', () => {
  it('drops orphaned rows and keeps live ones', async () => {
    await admin`DELETE FROM search_outbox`
    // Two orphans and one live row: only the orphans are dropped.
    await orphanRow(`${LIVE_PAGE}-ghost-a`)
    await orphanRow(`${LIVE_PAGE}-ghost-b`)
    await admin`INSERT INTO search_outbox (tenant_id, page_id, operation) VALUES (${TENANT}, ${LIVE_PAGE}, 'upsert')`
    expect(await outboxCount(GHOST_TENANT)).toBe(2)

    await drainOutbox(driver)
    expect(await outboxCount(GHOST_TENANT), 'the impossible rows are gone').toBe(0)
    expect(lastDrainOutcome().dropped, 'and the drain said how many').toBe(2)
    // The live row was indexed in the same pass.
    expect(await outboxCount(TENANT), 'the real intent was processed, not dropped').toBe(0)
  }, 120_000)

  it('keeps a live tenant\'s failing row', async () => {
    await admin`DELETE FROM search_outbox`
    await admin`INSERT INTO search_outbox (tenant_id, page_id, operation) VALUES (${TENANT}, ${LIVE_PAGE}, 'upsert')`
    await drainOutbox(refusingDriver(driver))
    expect(lastDrainOutcome().dropped, 'nothing was dropped for a living tenant').toBe(0)
    expect(await outboxCount(TENANT), 'the row stayed, to be retried when the store is back').toBe(1)
    await admin`DELETE FROM search_outbox`
  }, 120_000)
})

describe('the CLI does not stop at a batch that indexed nothing', () => {
  it('indexes a fresh row queued behind many orphans', async () => {
    await admin`DELETE FROM search_outbox`
    // More orphans than one batch (50), all older than the live row.
    for (let i = 0; i < 60; i++) await orphanRow(`${LIVE_PAGE}-wall-${i}`)
    await admin`INSERT INTO search_outbox (tenant_id, page_id, operation) VALUES (${TENANT}, ${LIVE_PAGE}, 'upsert')`
    await driver.deleteDoc(LIVE_PAGE).catch(() => {})

    const result = await runSearchSync(driver)
    expect(result.processed, `fresh row should be processed: ${JSON.stringify(result)}`).toBeGreaterThanOrEqual(1)
    expect(result.dropped, 'orphans should be dropped').toBeGreaterThanOrEqual(60)
    expect(await outboxCount(TENANT), 'nothing of ours is left queued').toBe(0)
    expect(await outboxCount(GHOST_TENANT)).toBe(0)
  }, 180_000)

  it('reports rows left behind', async () => {
    await admin`DELETE FROM search_outbox`
    await admin`INSERT INTO search_outbox (tenant_id, page_id, operation) VALUES (${TENANT}, ${LIVE_PAGE}, 'upsert')`
    const result = await runSearchSync(refusingDriver(driver))
    // Returning only a count of 0 here would look like an empty queue.
    expect(result.processed).toBe(0)
    expect(result.failed, 'should report failed rows').toBeGreaterThanOrEqual(1)
    await admin`DELETE FROM search_outbox`
  }, 120_000)
})
