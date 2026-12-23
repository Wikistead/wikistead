import { captureError } from '@wikistead/hooks'
import { runInAuthzScope, SYSTEM_SCOPE } from '@wikistead/authz'
import type { PendingQuery, Row } from 'postgres'
import { pool } from './pool.js'
import { withSpan } from '../telemetry/tracing.js'
import { mayDoExternalWork } from '../site-gate.js'

// The outbox lease shared by every reliable outbox (search, audit, webhooks, email, imports,
// analytics, FGA tuple deletes, storage purge). A short claim statement marks rows with FOR UPDATE
// SKIP LOCKED, external I/O runs outside any transaction, success deletes and failure leaves the row.
// Delivery is at-least-once, and a crashed worker's claim goes stale and is retried.

// How long a claim may sit before a crashed worker's rows become claimable again. Passed as a
// parameter cast with `::interval`, so this constant is the only definition.
export const OUTBOX_STALE_CLAIM = '2 minutes'

// Claim a disjoint batch of due rows (SKIP LOCKED across workers). `extraDue` narrows candidacy, e.g.
// a backoff gate. `orderBy` picks the fairness column.
//
// Rows of a workspace pending removal (`tenants.deleted_at IS NOT NULL`) are never claimed. This is
// enforced here because every outbox claims through this function. `tenants` has no RLS, so the
// bare-pool subquery sees real rows.
//
// The `tenant_id` constraint on `T` makes an outbox row type without that column a compile error
// instead of a runtime 42703 swallowed by the worker loop.
export async function claimOutboxBatch<T extends Row & { tenant_id: string }>(opts: {
  table: string
  returning: string[]
  batch: number
  orderBy?: string
  extraDue?: PendingQuery<Row[]>
  /**
   * Values of the table's `class` column that are claimed even during the workspace's removal window.
   * Only the email outbox uses it, for removal notices.
   */
  admitFrozenClasses?: readonly string[]
}): Promise<T[]> {
  const table = pool(opts.table)
  const order = pool(opts.orderBy ?? 'created_at')
  const cols = pool(opts.returning)
  // Default fragments are `AND TRUE` / `OR FALSE`, because an empty postgres.js fragment can
  // collapse the surrounding SQL.
  const due = opts.extraDue ?? pool`AND TRUE`
  const admit = opts.admitFrozenClasses?.length ? pool`OR class IN ${pool([...opts.admitFrozenClasses])}` : pool`OR FALSE`
  // `UPDATE … WHERE id IN (SELECT … LIMIT n FOR UPDATE SKIP LOCKED)` can claim more than `n` rows: a
  // nested-loop semi-join re-evaluates the subquery per outer row. A MATERIALIZED CTE is evaluated once.
  const rows = await pool`
    WITH due_rows AS MATERIALIZED (
      SELECT id AS claim_id FROM ${table}
      WHERE (claimed_at IS NULL OR claimed_at < now() - ${OUTBOX_STALE_CLAIM}::interval)
        AND (tenant_id NOT IN (SELECT id FROM tenants WHERE deleted_at IS NOT NULL) ${admit})
        ${due}
      ORDER BY ${order}
      LIMIT ${opts.batch}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE ${table} SET claimed_at = now()
    FROM due_rows
    WHERE ${table}.id = due_rows.claim_id
    RETURNING ${cols}
  `
  return rows as unknown as T[]
}


// The shared periodic drain loop: an in-process guard against overlap (SKIP LOCKED handles other
// instances), a capped burst per tick to clear backlog, and errors retried on the next tick. Start it
// from the server entry only. Tests call drain functions directly.
//
// Each pass runs in a root span named by `label`. `opts.external` marks drains with side effects
// outside our own stores (mail, imports, storage purge). They first ask the site gate (site-gate.ts) whether
// this site may act. Authz-repair and search drains are intentionally not gated.
export function startOutboxDrainWorker(drain: () => Promise<number>, intervalMs: number, label = 'outbox', opts: { external?: boolean } = {}): () => void {
  let running = false
  const timer = setInterval(async () => {
    if (running) return
    running = true
    try {
      if (opts.external && !(await mayDoExternalWork(label))) return
      // Background work runs under an explicit system scope, so it is not mistaken for a request
      // that forgot to declare one.
      await runInAuthzScope(SYSTEM_SCOPE, async () => {
        // Written as `() => drain()` because the authz-scope test detects drains by the `drain(` call.
        for (let i = 0; i < 20 && (await withSpan('outbox.drain', { 'outbox.worker': label }, () => drain())) > 0; i++) { /* clear backlog, capped */ }
      })
    } catch (err) {
      captureError(err, { worker: label })
      /* next tick retries */
    } finally {
      running = false
    }
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}
