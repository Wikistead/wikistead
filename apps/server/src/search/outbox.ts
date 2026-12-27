import { captureError, isSearchUnavailable } from '@wikistead/hooks'
import { describeFailure } from './failure-cause.js'
import type { Sql } from 'postgres'
import { pool } from '../db/pool.js'
import { claimOutboxBatch, startOutboxDrainWorker } from '../db/outbox-lease.js'
import { fgaClient } from '@wikistead/authz'
import { buildSearchDoc } from './doc-builder.js'
import type { SearchDriver } from './driver.js'
import { withPageVector } from '../embeddings/page-vector.js'

export interface OutboxEntry {
  tenantId: string
  pageId: string
  operation: 'upsert' | 'delete'
}

// Records a reindex intent. Call inside the same transaction as the change it reflects.
// Returns the entry id for processOutboxAsync.
export async function enqueueOutbox(sql: Sql, entry: OutboxEntry): Promise<string> {
  const [{ id }] = await sql<[{ id: string }]>`
    INSERT INTO search_outbox (tenant_id, page_id, operation)
    VALUES (${entry.tenantId}, ${entry.pageId}, ${entry.operation})
    RETURNING id
  `
  return id
}

// Fire-and-forget processing that does not block the request. A Meilisearch failure only delays freshness,
// since GET /search re-checks FGA. The entry is deleted only after Meilisearch confirms (at-least-once,
// writes are idempotent). Failed entries are retried by the background worker below.

interface ClaimedRow { id: string; tenant_id: string; page_id: string; operation: 'upsert' | 'delete' }

// After each successful reindex, publish `wks:dict:<tenantId>` so connected clients drop a title that may
// no longer be visible from their link dictionary. Uses this reliable path because it is security-relevant.
// The publisher is injected from buildApp. Without Valkey it is a no-op and clients refetch later.
export const DICT_CHANNEL_PREFIX = 'wks:dict:'
let dictInvalidatePublisher: ((tenantId: string, pageId: string) => void) | null = null
export function setDictInvalidatePublisher(fn: ((tenantId: string, pageId: string) => void) | null): void {
  dictInvalidatePublisher = fn
}
function publishDictInvalidate(tenantId: string, pageId: string): void {
  try { dictInvalidatePublisher?.(tenantId, pageId) } catch { /* publish is liveness only */ }
}

// Background drain: reindexes rows the inline path did not handle (collab body edits) and retries
// failures. Claims use FOR UPDATE SKIP LOCKED, so instances take disjoint batches. A row claimed by a
// crashed worker is reclaimed after the stale window. Rows are deleted only on success.
export async function drainOutbox(
  driver: SearchDriver,
  // `pageId` restricts the claim to one page, so tests sharing the queue only drain their own rows.
  // `onUnavailable` takes over reporting when the engine is down. Without it each failure is reported here.
  opts: { batch?: number; pageId?: string; onUnavailable?: (err: unknown) => void } = {},
): Promise<number> {
  // The claim statement and stale window live in the shared lease primitive.
  const claimed = await claimOutboxBatch<ClaimedRow>({
    table: 'search_outbox',
    returning: ['id', 'tenant_id', 'page_id', 'operation'],
    batch: opts.batch ?? 50,
    ...(opts.pageId ? { extraDue: pool`AND page_id = ${opts.pageId}` } : {}),
  })
  // Rows whose tenant no longer exists can never succeed and would block the head of the queue, so they
  // are dropped. Every other failure is retried.
  const orphans = await dropOrphanedRows(claimed)
  const live = claimed.filter((row) => !orphans.has(row.id))
  let processed = 0
  const causes: string[] = []
  for (const [i, row] of live.entries()) {
    try {
      const { vectorPending } = await reindexOne(driver, row.tenant_id, row.page_id, row.operation)
      publishDictInvalidate(row.tenant_id, row.page_id)
      // The document is written but its vector is still owed: keep the row for retry.
      if (vectorPending) continue
      await pool`DELETE FROM search_outbox WHERE id = ${row.id}`
      processed++
    } catch (err) {
      const unavailable = isSearchUnavailable(err)
      if (unavailable && opts.onUnavailable) opts.onUnavailable(err)
      else captureError(err, { tenantId: row.tenant_id, worker: 'search' })
      causes.push(describeFailure(err))
      // Leave the row. It is retried after the stale window.
      if (unavailable) {
        // The rest would fail the same way. Give those rows back, so they are drained as soon as the engine
        // answers. This row keeps its claim, so one that always fails cannot block the queue.
        const rest = live.slice(i + 1).map((r) => r.id)
        if (rest.length > 0) await pool`UPDATE search_outbox SET claimed_at = NULL WHERE id = ANY(${rest})`
        break
      }
    }
  }
  // `claimed` distinguishes an empty queue from a batch that failed entirely.
  lastDrain = { claimed: claimed.length, processed, dropped: orphans.size, causes }
  return processed
}

// The outcome of the most recent drain, for callers that must tell an empty queue from a failed batch.
// `causes` has one redacted line per row that failed.
export interface DrainOutcome { claimed: number; processed: number; dropped: number; causes: string[] }
let lastDrain: DrainOutcome = { claimed: 0, processed: 0, dropped: 0, causes: [] }
export const lastDrainOutcome = (): DrainOutcome => lastDrain

// Deletes claimed rows whose tenant is gone and returns their ids. Uses the pool, with no tenant handle.
async function dropOrphanedRows(claimed: ClaimedRow[]): Promise<Set<string>> {
  const dropped = new Set<string>()
  if (claimed.length === 0) return dropped
  const tenantIds = [...new Set(claimed.map((r) => r.tenant_id))]
  const liveTenants = new Set(
    (await pool<{ id: string }[]>`SELECT id FROM tenants WHERE id = ANY(${tenantIds})`).map((r) => r.id),
  )
  const byTenant = new Map<string, string[]>()
  for (const row of claimed) {
    if (liveTenants.has(row.tenant_id)) continue
    byTenant.set(row.tenant_id, [...(byTenant.get(row.tenant_id) ?? []), row.id])
    dropped.add(row.id)
  }
  for (const [tenantId, ids] of byTenant) {
    await pool`DELETE FROM search_outbox WHERE id = ANY(${ids})`
    console.warn(`[search:drain] dropped ${ids.length} reindex intent(s) for tenant ${tenantId}: the tenant no longer exists`)
  }
  return dropped
}

// Starts the periodic drain. Call from the server entry so tests spawn no timer.
export function startOutboxWorker(driver: SearchDriver, intervalMs = 2000, onUnavailable?: (err: unknown) => void): () => void {
  return startOutboxDrainWorker(() => drainOutbox(driver, onUnavailable ? { onUnavailable } : {}), intervalMs, 'search')
}

// One reindex: build the document, attach the vector and write it, or delete it if the page is gone.
// Shared by the drain worker and the inline path.
async function reindexOne(
  driver: SearchDriver, tenantId: string, pageId: string, operation: 'upsert' | 'delete',
): Promise<{ vectorPending: boolean }> {
  if (operation === 'upsert') {
    const doc = await buildSearchDoc(pool, fgaClient, pageId, tenantId)
    if (doc) {
      const { doc: indexed, pending } = await withPageVector(doc)
      await driver.upsertDoc(indexed)
      return { vectorPending: pending }
    }
    // Page no longer exists: remove stale Meili doc if present.
  }
  await driver.deleteDoc(pageId)
  return { vectorPending: false }
}

export function processOutboxAsync(
  driver: SearchDriver,
  outboxId: string,
  entry: OutboxEntry,
): void {
  void (async () => {
    try {
      const { vectorPending } = await reindexOne(driver, entry.tenantId, entry.pageId, entry.operation)
      publishDictInvalidate(entry.tenantId, entry.pageId)
      // Delete only after Meilisearch confirms and the vector is written.
      if (!vectorPending) await pool`DELETE FROM search_outbox WHERE id = ${outboxId}`
    } catch {
      // Leave entry in outbox. Caller already received API success.
    }
  })()
}
