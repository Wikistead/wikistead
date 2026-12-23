import { deleteTuples, isAlreadyConverged } from '@wikistead/authz'
import type { OpenFgaClient } from '@openfga/sdk'
import type { Sql } from 'postgres'
import { pool } from './pool.js'
import { claimOutboxBatch, startOutboxDrainWorker } from './outbox-lease.js'

// Outbox for OpenFGA tuple deletes. A member removal must not block on the store being down, but a
// failed delete must not be forgotten: an orphaned tuple cannot be found later because every sweep
// starts from a row. The queue row is written in the removing transaction, the store call happens
// after commit, and success deletes the row, so a crash between commit and call is also covered.

export type TupleIntent = { subject: string; relation: string; object: string }

/**
 * Record tuple deletions that must eventually happen. Pass the transaction handle of the write that
 * makes them necessary, so both commit together.
 */
export async function enqueueTupleDeletes(tx: Sql, tenantId: string, intents: TupleIntent[]): Promise<void> {
  if (intents.length === 0) return
  const rows = intents.map((i) => ({ tenant_id: tenantId, subject: i.subject, relation: i.relation, object: i.object }))
  await tx`INSERT INTO fga_tuple_outbox ${tx(rows, 'tenant_id', 'subject', 'relation', 'object')}`
}

async function dropRow(tenantId: string, i: TupleIntent): Promise<void> {
  await pool`
    DELETE FROM fga_tuple_outbox
     WHERE tenant_id = ${tenantId} AND subject = ${i.subject} AND relation = ${i.relation} AND object = ${i.object}
  `.catch(() => {}) // a row outliving a completed delete only costs one converged retry
}

/**
 * Try the deletes now, dropping the queue row for each one that succeeds. Call after commit. Never
 * throws, and failures stay queued for the drain.
 */
export async function flushTupleDeletes(fga: OpenFgaClient, tenantId: string, intents: TupleIntent[]): Promise<void> {
  for (const i of intents) {
    try {
      await deleteTuples(fga, [{ user: i.subject, relation: i.relation, object: i.object }])
    } catch (err) {
      // Already gone counts as done (see the drain below).
      if (!isAlreadyConverged(err)) continue
    }
    await dropRow(tenantId, i)
  }
}

type ClaimedRow = { id: string; tenant_id: string; subject: string; relation: string; object: string }

/**
 * Retry what the flush could not complete. Returns how many rows left the queue.
 *
 * The store rejects deleting an absent tuple. `deleteTuples` reports that as `alreadyConverged`, which
 * counts as success under at-least-once delivery. Deletes go one tuple at a time because a batch
 * delete is all-or-nothing. Rows that keep failing stay queued: they are the only record of the tuple.
 */
export async function drainTupleOutbox(fga: OpenFgaClient, opts: { batch?: number } = {}): Promise<number> {
  const claimed = await claimOutboxBatch<ClaimedRow>({
    table: 'fga_tuple_outbox',
    returning: ['id', 'tenant_id', 'subject', 'relation', 'object'],
    batch: opts.batch ?? 100,
  })
  let drained = 0
  for (const r of claimed) {
    try {
      await deleteTuples(fga, [{ user: r.subject, relation: r.relation, object: r.object }])
    } catch (err) {
      if (!isAlreadyConverged(err)) continue // leave it claimed so the claim ages out and it is retried
    }
    await pool`DELETE FROM fga_tuple_outbox WHERE id = ${r.id}`
    drained++
  }
  return drained
}

/**
 * How many rows are waiting and how old the oldest is. An old row needs an operator's attention.
 */
export async function tupleOutboxBacklog(): Promise<{ waiting: number; oldestAgeSeconds: number | null }> {
  const [row] = await pool<{ waiting: number; oldest: Date | null }[]>`
    SELECT count(*)::int AS waiting, min(created_at) AS oldest FROM fga_tuple_outbox`
  const oldest = row?.oldest ?? null
  return {
    waiting: row?.waiting ?? 0,
    oldestAgeSeconds: oldest ? Math.floor((Date.now() - oldest.getTime()) / 1000) : null,
  }
}

export function startTupleOutboxWorker(
  fga: OpenFgaClient,
  intervalMs: number,
  log?: (m: Record<string, unknown>) => void,
): () => void {
  return startOutboxDrainWorker(async () => {
    const drained = await drainTupleOutbox(fga)
    // Log when work was done or a backlog remains.
    const backlog = await tupleOutboxBacklog()
    if (log && (drained > 0 || backlog.waiting > 0)) log({ drained, ...backlog, msg: 'fga tuple outbox' })
    return drained
  }, intervalMs)
}
