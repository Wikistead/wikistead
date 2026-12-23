import { captureError } from '@wikistead/hooks'
import { camelizeRow, type CamelRow } from '../api-case.js'
import { runInAuthzScope, SYSTEM_SCOPE } from '@wikistead/authz'
import { mayDoExternalWork } from '../site-gate.js'
import { createHmac, randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Sql } from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import { resolveEntitlements } from '@wikistead/entitlements'
import { pool } from '../db/pool.js'
import { claimOutboxBatch } from '../db/outbox-lease.js'
import type { TenantDb } from '../db/index.js'
import { withTenantTx, registry } from '../db/index.js'
import { encryptSecret, decryptSecret } from '../auth/secret-crypto.js'
import { guardedFetch } from '../safe-fetch.js'
import { pageEventDisposition } from '../page-disposition.js'
import { egressVerdict } from '../webhooks/egress.js'
import { currentActorKeyId } from '@wikistead/events'
import { auditIfEntitled, auditActor } from '../audit/sink.js'
import { enqueueEmailOutbox } from '../email/outbox.js'
import { WEBHOOK_DISABLED_ADMIN_CLASS } from '../email/webhook-disabled-classes.js'
import type { DomainEvent } from '@wikistead/events'
import { problem, problemFromLegacy } from '../problem.js'
import { openCursor, sealNext, limitParam } from '../pagination-cursor.js'

// Outbound webhooks. Subscriptions are admin-managed and need the `webhooks` entitlement to create or
// re-enable. Events are enqueued in the operation's transaction, so they survive a crash after commit.
// A worker fans each event out into one delivery row per matching endpoint, each with its own retry
// schedule, so one endpoint being down never causes a resend to another. Attempts are HMAC-signed and
// sent through the SSRF-safe client (re-resolved per attempt, redirects not followed). A delivery is
// retried for about a day. An endpoint that failed throughout is disabled and the admins are mailed.
// Payloads are thin (ids, type, actor, timestamp), and events about private or draft pages are never
// delivered.

// Headers sent on every attempt. The documented list is checked against this constant.
export const WEBHOOK_HEADERS = Object.freeze({
  event: 'X-Wikistead-Event',
  delivery: 'X-Wikistead-Delivery',
  timestamp: 'X-Wikistead-Timestamp',
  signature: 'X-Wikistead-Signature',
})
export const WEBHOOK_USER_AGENT = 'Wikistead-Webhooks/1'

// Delay after each failed attempt: 1 min, 5 min, 30 min, 2 h, 6 h, 15 h, each with up to ±10% jitter.
// The seventh failure gives up (about 23.5 h after the first attempt).
export const WEBHOOK_RETRY_DELAYS_MS: readonly number[] = Object.freeze([60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 54_000_000])
export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_RETRY_DELAYS_MS.length + 1
const JITTER = 0.1
// A given-up or canceled delivery stays this long for the admin view, then the drain deletes it.
const TERMINAL_RETENTION = '7 days'
// A page event whose page#space tuple is not written yet is FGA lag, with nothing wrong at the receiver, so it has
// its own short budget on the event row (30 s * 2^n, 6 tries, about 15 minutes) and never touches an
// endpoint's counters.
const NOT_READY_MAX_ATTEMPTS = 6
const NOT_READY_BACKOFF_BASE_S = 30

/** The delay before the next attempt once `failedAttempts` attempts have failed (1 gives the first delay). */
export function webhookRetryDelayMs(failedAttempts: number, rand: () => number = Math.random): number {
  const base = WEBHOOK_RETRY_DELAYS_MS[Math.min(Math.max(failedAttempts, 1), WEBHOOK_RETRY_DELAYS_MS.length) - 1]!
  return Math.round(base * (1 + (rand() * 2 - 1) * JITTER))
}

const WEBHOOK_COLUMNS = ['id', 'url', 'event_filter', 'active', 'failure_count', 'created_at', 'disabled_reason', 'disabled_at', 'last_success_at', 'last_failure_at', 'last_failure'] as const
export interface WebhookRow {
  id: string; url: string; event_filter: string[] | null; active: boolean; failure_count: number; created_at: Date
  disabled_reason: 'manual' | 'failing' | null; disabled_at: Date | null
  last_success_at: Date | null; last_failure_at: Date | null; last_failure: string | null
}
export interface WebhookOutboxRow { id: string; tenant_id: string; event_type: string; payload: Record<string, unknown>; attempts: number; settled_disposition: 'deliver' | 'suppress' | null }
export interface WebhookDeliveryRow {
  id: string; tenant_id: string; webhook_id: string; event_id: string; event_type: string; payload: Record<string, unknown>
  attempts: number; first_attempt_at: Date | null
}
/** The transport for an attempt, returning the response status. Tests inject one, and production uses guardedFetch. */
export type WebhookSend = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number }>

// ── model (admin CRUD) ──────────────────────────────────────────────────────

// Create a webhook (entitlement-gated). The secret is generated server-side, encrypted at rest, and
// returned only once. The SSRF screen is applied at delivery time, since DNS can change.
export async function createWebhook(
  db: TenantDb,
  args: { tenantId: string; plan: string; userId: string; url: string; eventFilter?: string[] | null },
): Promise<{ id: string; secret: string }> {
  if (!resolveEntitlements(args.plan).webhooks) throw Object.assign(new Error('webhooks not available on this plan'), { statusCode: 402, code: 'webhooks_not_entitled' })
  let u: URL
  try { u = new URL(args.url) } catch { throw Object.assign(new Error('invalid url'), { statusCode: 400, code: 'webhook_url_invalid' }) }
  // https only, matching the delivery client. An http:// URL would create a hook that can never
  // deliver and gets auto-disabled.
  if (u.protocol !== 'https:') throw Object.assign(new Error('url must be https'), { statusCode: 400, code: 'webhook_url_not_https' })
  const secret = randomBytes(24).toString('base64url')
  const filter = args.eventFilter && args.eventFilter.length ? args.eventFilter : null
  const [row] = await db.sql<{ id: string }[]>`
    INSERT INTO webhooks (tenant_id, url, secret_enc, event_filter, created_by)
    VALUES (${args.tenantId}, ${args.url}, ${encryptSecret(secret)}, ${filter as unknown as string[] | null}, ${`user:${args.userId}`})
    RETURNING id`
  return { id: row!.id, secret } // the only time the secret is returned
}

// One row per subscription, keyset-paged with `id` as the tiebreaker (`created_at` is not unique when
// a script creates several).
export const WEBHOOKS_PAGE_LIMIT = 50

export interface WebhookPage { webhooks: CamelRow<WebhookRow>[]; nextCursor: string | null }

export async function listWebhooks(
  db: TenantDb, opts: { limit?: number; cursor?: string } = {},
): Promise<WebhookPage> {
  const limit = Math.min(200, Math.max(1, opts.limit ?? WEBHOOKS_PAGE_LIMIT))
  const at = opts.cursor?.indexOf('|') ?? -1
  const after = opts.cursor && at > 0 ? { at: opts.cursor.slice(0, at), id: opts.cursor.slice(at + 1) } : null
  // The cursor is an epoch numeric because `created_at` has microsecond precision and
  // `toISOString()` stops at milliseconds, which on this DESC walk would skip rows. Same format as
  // `/spaces` and `/members`.
  const rows = await db.sql<(WebhookRow & { cursor_at: string })[]>`
    SELECT ${db.sql([...WEBHOOK_COLUMNS])},
           extract(epoch from created_at)::text AS cursor_at
      FROM webhooks
    WHERE TRUE ${after ? db.sql`AND (created_at, id) < (to_timestamp(${after.at}::numeric), ${after.id})` : db.sql``}
    ORDER BY created_at DESC, id DESC
    LIMIT ${limit + 1}`
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const last = page[page.length - 1]
  return {
    webhooks: page.map(({ cursor_at: _drop, ...w }) => camelizeRow(w)),
    nextCursor: hasMore && last ? `${last.cursor_at}|${last.id}` : null,
  }
}

// Deliveries are deleted with the hook in the same transaction: webhook_deliveries has no foreign key
// to webhooks (a namespace-isolated tenant keeps its hooks in its own schema).
export async function deleteWebhook(db: TenantDb, id: string): Promise<boolean> {
  return db.tx(async (tx) => {
    const rows = await tx<{ tenant_id: string }[]>`DELETE FROM webhooks WHERE id = ${id} RETURNING tenant_id`
    if (rows.length === 0) return false
    await tx`DELETE FROM webhook_deliveries WHERE webhook_id = ${id} AND tenant_id = ${rows[0]!.tenant_id}`
    return true
  })
}

// The on/off switch. `active: false` cancels pending and retrying deliveries in the same transaction,
// and events that happen while off are not fanned out to the hook. Nothing is replayed when it is
// turned back on. `active: true` needs the `webhooks` entitlement and resets the failure counter.
// Returns null for an unknown or another tenant's id (both a 404).
export async function setWebhookActive(
  db: TenantDb,
  tenant: { id: string; plan: string },
  args: { id: string; active: boolean; actorSub: string },
): Promise<CamelRow<WebhookRow> | null> {
  const row = await db.tx(async (tx) => {
    const [cur] = await tx<{ id: string; active: boolean; disabled_reason: string | null }[]>`
      SELECT id, active, disabled_reason FROM webhooks WHERE id = ${args.id} FOR UPDATE`
    if (!cur) return null
    if (args.active) {
      if (!resolveEntitlements(tenant.plan).webhooks) throw Object.assign(new Error('webhooks not available on this plan'), { statusCode: 402, code: 'webhooks_not_entitled' })
      await tx`UPDATE webhooks SET active = TRUE, failure_count = 0, disabled_reason = NULL, disabled_at = NULL WHERE id = ${args.id}`
      await auditIfEntitled(tx, tenant, { actor: auditActor(`user:${args.actorSub}`), action: 'webhook.enabled', target: `webhook:${args.id}` })
    } else {
      // An already-off hook keeps its original reason (a system-disabled hook does not become admin-stopped).
      if (cur.active) {
        await tx`UPDATE webhooks SET active = FALSE, disabled_reason = 'manual', disabled_at = now() WHERE id = ${args.id}`
        await auditIfEntitled(tx, tenant, {
          actor: auditActor(`user:${args.actorSub}`), action: 'webhook.disabled', target: `webhook:${args.id}`,
          changes: { webhook_disabled_reason: { from: null, to: 'manual' } },
        })
      }
      await cancelPendingDeliveries(tx, tenant.id, args.id)
    }
    const [out] = await tx<WebhookRow[]>`SELECT ${tx([...WEBHOOK_COLUMNS])} FROM webhooks WHERE id = ${args.id}`
    return out!
  })
  return row ? camelizeRow(row) : null
}

// Cancel everything still pending for this hook. `next_attempt_at` doubles as the end time read by the
// 7-day sweep.
async function cancelPendingDeliveries(sql: Sql, tenantId: string, webhookId: string, at: Date | null = null): Promise<void> {
  await sql`
    UPDATE webhook_deliveries SET status = 'canceled', claimed_at = NULL, next_attempt_at = COALESCE(${at?.toISOString() ?? null}::timestamptz, now())
    WHERE webhook_id = ${webhookId} AND tenant_id = ${tenantId} AND status = 'pending'`
}

// ── in-tx enqueue ───────────────────────────────────────────────────────────

// Enqueue a webhook event in the operation's transaction. The private/draft filter runs at drain time,
// since it needs current FGA state.
//
// The egress verdict is applied here and only here: rows reach the outbox from the event bridge and
// from two call sites that enqueue in their own transaction, and a durable row holding a forbidden
// field would leak to whoever reads the table later.
//
// Returns the row id, or `null` when the verdict is `drop` and no row was written.
export async function enqueueWebhookOutbox(
  sql: Sql,
  args: { tenantId: string; eventType: DomainEvent['type']; payload: Record<string, unknown>; settled?: 'deliver' | 'suppress' },
): Promise<string | null> {
  // `eventType` is the union (narrower than `string`), so an event type without an egress rule fails to compile.
  const verdict = egressVerdict(args.eventType)
  if (verdict.kind === 'drop') return null
  // `occurredAt` and `actorKeyId` are stamped here so the payload is the same whichever path enqueued it.
  const stamped: Record<string, unknown> = { ...args.payload }
  if (!('occurredAt' in stamped)) stamped.occurredAt = new Date().toISOString()
  if ('actorId' in stamped && !('actorKeyId' in stamped)) {
    const keyId = currentActorKeyId()
    if (keyId) stamped.actorKeyId = keyId
  }
  // Only the fields the verdict allows are kept. Testing with `in` means an absent optional
  // field stays absent. A default would turn it into null.
  const payload: Record<string, unknown> = {}
  for (const field of verdict.fields) if (field in stamped) payload[field] = stamped[field]
  // A `settled` disposition was decided before the act destroyed what it depends on. `suppress` still
  // writes a row, so a suppressed event can be told apart from one never enqueued. The drain deletes it.
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO webhook_outbox (tenant_id, event_type, payload, settled_disposition)
    VALUES (${args.tenantId}, ${args.eventType}, ${payload as unknown as string}, ${args.settled ?? null})
    RETURNING id`
  return row!.id
}

// ── delivery worker ─────────────────────────────────────────────────────────

// The page disposition lives in ../page-disposition.ts, shared with the email drain.

const signBody = (secret: string, ts: string, body: string) => `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`

/** Drain options besides the batch size: a transport and a clock, for tests. */
export interface WebhookDrainOpts {
  batch?: number
  send?: WebhookSend
  /** Clock for signing, scheduling and "since when". Absent means the database clock (production). */
  now?: () => Date
  /** Source of jitter in [0, 1). */
  random?: () => number
  /** Drain one tenant's rows only. Production passes nothing (the worker is cross-tenant). Tests sharing a database pass their own. */
  tenantId?: string
}

// Due-narrowing fragment for both claims. `AND TRUE` because an empty postgres.js fragment breaks the surrounding SQL.
const onlyTenant = (tenantId: string | undefined) => (tenantId ? pool`AND tenant_id = ${tenantId}` : pool`AND TRUE`)

// Error class of a failed attempt for the admin view: the HTTP status or the error `code`, never a message or body.
const failureClass = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' && code ? code.slice(0, 64) : 'network_error'
}

// "Now" for SQL: the injected clock in tests, else the database clock (a host clock ahead of the
// database's would make rows look not yet due).
const clockSql = (now: (() => Date) | undefined) => pool`COALESCE(${now ? now().toISOString() : null}::timestamptz, now())`

// ── step 1: fan an event out into one delivery per matching endpoint ─────────

// Drain a batch of due event rows. The page disposition is decided here, before any delivery exists.
// `not-ready` retries on its own short budget. Otherwise each active hook whose filter matches gets a
// delivery row and the event row is deleted in the same transaction (a re-run inserts nothing twice:
// UNIQUE (webhook_id, event_id)).
//
// Same lease pattern as the audit/search outboxes: a short claim UPDATE (FOR UPDATE SKIP LOCKED, stale
// claims re-claimed after 2 minutes), the work, then one short bookkeeping transaction.
export async function fanOutWebhookOutbox(fga: OpenFgaClient, opts: Pick<WebhookDrainOpts, 'batch' | 'tenantId'> = {}): Promise<number> {
  // The claim and stale window come from the shared lease primitive, and this adds the backoff gate.
  const rows = await claimOutboxBatch<WebhookOutboxRow>({
    table: 'webhook_outbox',
    returning: ['id', 'tenant_id', 'event_type', 'payload', 'attempts', 'settled_disposition'],
    batch: opts.batch ?? 20,
    orderBy: 'next_attempt_at',
    extraDue: pool`AND next_attempt_at <= now() ${onlyTenant(opts.tenantId)}`,
  })
  // Reschedule with backoff (or drop once exhausted) and release the claim, so next_attempt_at decides when it runs again.
  const retryOrDrop = async (row: WebhookOutboxRow) => {
    if (row.attempts + 1 >= NOT_READY_MAX_ATTEMPTS) { await pool`DELETE FROM webhook_outbox WHERE id = ${row.id}`; return }
    const backoff = NOT_READY_BACKOFF_BASE_S * Math.pow(2, row.attempts)
    await pool`UPDATE webhook_outbox SET attempts = attempts + 1, claimed_at = NULL, next_attempt_at = now() + (${backoff} || ' seconds')::interval WHERE id = ${row.id}`
  }
  let handled = 0
  for (const row of rows) {
    try {
      // A private page is dropped. A page whose page#space link is not written yet (publish writes it
      // just after its transaction) is retried, and dropped only once attempts run out. It is never
      // delivered while unlinked, so a real draft stays hidden.
      // Three event types concern an act that destroys what this check reads (purge deletes the tuples,
      // making a page private writes the hiding marker). For those the answer was decided at the act and
      // stored on the row, and re-checking now would always refuse.
      const disp = row.settled_disposition ?? (await pageEventDisposition(fga, row.payload))
      if (disp === 'suppress') { await pool`DELETE FROM webhook_outbox WHERE id = ${row.id}`; handled++; continue }
      if (disp === 'not-ready') { await retryOrDrop(row); handled++; continue }
      // One short transaction: the tenant's active hooks, the deliveries, and deleting the event row.
      // webhook_outbox and webhook_deliveries have no RLS, so they can share the tenant-scoped transaction.
      await withTenantTx(row.tenant_id, async (tx) => {
        const hooks = await tx<{ id: string; event_filter: string[] | null }[]>`SELECT id, event_filter FROM webhooks WHERE active = TRUE`
        for (const h of hooks) {
          if (h.event_filter && !h.event_filter.includes(row.event_type)) continue // filtered out
          await tx`
            INSERT INTO webhook_deliveries (tenant_id, webhook_id, event_id, event_type, payload)
            VALUES (${row.tenant_id}, ${h.id}, ${row.id}, ${row.event_type}, ${row.payload as unknown as string})
            ON CONFLICT (webhook_id, event_id) DO NOTHING`
        }
        await tx`DELETE FROM webhook_outbox WHERE id = ${row.id}`
      })
      handled++
    } catch (err) {
      captureError(err, { worker: 'webhooks' })
      // On a crash the row stays claimed and is retried after the stale window with its attempt count
      // unchanged (a crash is not a delivery failure).
    }
  }
  return handled
}

// ── step 2: deliver, one endpoint at a time ──────────────────────────────────

// Drain a batch of due deliveries: claim, one attempt each outside any transaction, then one short
// bookkeeping transaction. 2xx ends the delivery. Anything else (3xx, 4xx, 5xx, timeout, TLS/DNS
// failure, SSRF refusal) is rescheduled per WEBHOOK_RETRY_DELAYS_MS or given up after the seventh.
// Returns deliveries handled.
export async function drainWebhookDeliveries(opts: WebhookDrainOpts = {}): Promise<number> {
  const send: WebhookSend = opts.send ?? (guardedFetch({ maxBytes: 8 * 1024, timeoutMs: 10_000 }) as unknown as WebhookSend)
  const rand = opts.random ?? Math.random
  // Sweep finished rows older than 7 days (given up or canceled). Runs before the claim, whether or not anything is due.
  await pool`DELETE FROM webhook_deliveries WHERE status <> 'pending' AND next_attempt_at < now() - ${TERMINAL_RETENTION}::interval`
  const rows = await claimOutboxBatch<WebhookDeliveryRow>({
    table: 'webhook_deliveries',
    returning: ['id', 'tenant_id', 'webhook_id', 'event_id', 'event_type', 'payload', 'attempts', 'first_attempt_at'],
    batch: opts.batch ?? 20,
    orderBy: 'next_attempt_at',
    extraDue: pool`AND status = 'pending' AND next_attempt_at <= now() ${onlyTenant(opts.tenantId)}`,
  })
  let handled = 0
  for (const d of rows) {
    try {
      // The hook's current state: stopped or deleted since fan-out ends the delivery without an attempt.
      const hook = await withTenantTx(d.tenant_id, async (tx) => (await tx<{ url: string; secret_enc: string; active: boolean }[]>`
        SELECT url, secret_enc, active FROM webhooks WHERE id = ${d.webhook_id}`)[0])
      if (!hook) { await pool`DELETE FROM webhook_deliveries WHERE id = ${d.id}`; handled++; continue }
      if (!hook.active) { await pool`UPDATE webhook_deliveries SET status = 'canceled', claimed_at = NULL, next_attempt_at = now() WHERE id = ${d.id} AND status = 'pending'`; handled++; continue }

      // Body is `{ id, type, ...payload }`, where `id` is the event id, the same on every retry and endpoint.
      const body = JSON.stringify({ id: d.event_id, type: d.event_type, ...d.payload })
      const at = (opts.now ?? (() => new Date()))()
      const ts = String(Math.floor(at.getTime() / 1000)) // per attempt, so a late retry still verifies
      let status: number | null = null
      let errClass: string | null = null
      try {
        const res = await send(hook.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': WEBHOOK_USER_AGENT,
            [WEBHOOK_HEADERS.event]: d.event_type,
            [WEBHOOK_HEADERS.delivery]: d.event_id,
            [WEBHOOK_HEADERS.timestamp]: ts,
            [WEBHOOK_HEADERS.signature]: signBody(decryptSecret(hook.secret_enc), ts, body),
          },
          body,
        })
        status = res.status
      } catch (err) { errClass = failureClass(err) }
      const ok = status !== null && status >= 200 && status < 300 // redirects are not followed
      const last = ok ? null : String(status ?? errClass)
      const tenant = ok ? null : await registry.findById(d.tenant_id)
      await withTenantTx(d.tenant_id, async (tx) => {
        const base = clockSql(opts.now)
        if (ok) {
          await tx`DELETE FROM webhook_deliveries WHERE id = ${d.id}`
          await tx`UPDATE webhooks SET failure_count = 0, last_success_at = ${base} WHERE id = ${d.webhook_id}`
          return
        }
        const gaveUp = d.attempts + 1 >= WEBHOOK_MAX_ATTEMPTS
        // `status = 'pending'`: if an admin stopped the hook during this attempt, the row is already
        // canceled, and a late failure must not revive it or count against the hook.
        const moved = gaveUp
          ? await tx`
              UPDATE webhook_deliveries SET status = 'failed', attempts = attempts + 1, claimed_at = NULL, last_status = ${last},
                first_attempt_at = COALESCE(first_attempt_at, ${base}), next_attempt_at = ${base}
              WHERE id = ${d.id} AND status = 'pending'`
          : await tx`
              UPDATE webhook_deliveries SET attempts = attempts + 1, claimed_at = NULL, last_status = ${last},
                first_attempt_at = COALESCE(first_attempt_at, ${base}),
                next_attempt_at = ${base} + (${webhookRetryDelayMs(d.attempts + 1, rand)}::double precision * interval '1 millisecond')
              WHERE id = ${d.id} AND status = 'pending'`
        if (moved.count === 0) return
        await tx`UPDATE webhooks SET failure_count = failure_count + 1, last_failure_at = ${base}, last_failure = ${last} WHERE id = ${d.webhook_id}`
        if (!gaveUp) return
        // Given up with no 2xx since this delivery's first attempt: failing continuously for about a day.
        const off = await tx<{ id: string }[]>`
          UPDATE webhooks SET active = FALSE, disabled_reason = 'failing', disabled_at = ${base}
          WHERE id = ${d.webhook_id} AND active = TRUE
            AND (last_success_at IS NULL OR last_success_at < (SELECT first_attempt_at FROM webhook_deliveries WHERE id = ${d.id}))
          RETURNING id`
        if (off.length === 0) return
        await cancelPendingDeliveries(tx, d.tenant_id, d.webhook_id, opts.now?.() ?? null)
        // Sent once per disable, which the guard above ensures.
        const admins = await tx<{ sub: string }[]>`SELECT sub FROM members WHERE role = 'admin' AND deactivated_at IS NULL`
        await enqueueEmailOutbox(admins.map((a) => ({ tenantId: d.tenant_id, memberSub: a.sub, class: WEBHOOK_DISABLED_ADMIN_CLASS, notificationId: d.webhook_id })), tx)
        if (tenant) await auditIfEntitled(tx, { id: tenant.id, plan: String(tenant.plan) }, {
          actor: 'system', action: 'webhook.disabled', target: `webhook:${d.webhook_id}`,
          changes: { webhook_disabled_reason: { from: null, to: 'failing' } },
        })
      })
      handled++
    } catch (err) {
      captureError(err, { worker: 'webhooks' })
      // On a crash the delivery stays claimed and is retried after the stale window with its attempt count unchanged.
    }
  }
  return handled
}

// One pass of the worker: fan out due events, then deliver due deliveries. Returns rows handled.
export async function drainWebhookOutbox(fga: OpenFgaClient, opts: WebhookDrainOpts = {}): Promise<number> {
  const fanned = await fanOutWebhookOutbox(fga, { batch: opts.batch, tenantId: opts.tenantId })
  return fanned + (await drainWebhookDeliveries(opts))
}

// Poll-loop worker. An in-flight guard prevents overlap within an instance, and FOR UPDATE SKIP LOCKED
// handles multiple instances. Returns a stop() for graceful shutdown.
export function startWebhookDrainWorker(fga: OpenFgaClient, intervalMs = 5000): () => void {
  let running = false
  let stopped = false
  const tick = async () => {
    if (running || stopped) return
    running = true
    // Runs outside any request, so it declares an explicit unrestricted scope.
    // Delivery reaches external endpoints, so a stale (non-primary) site must not resend.
    try { if (!(await mayDoExternalWork('webhooks'))) return; await runInAuthzScope(SYSTEM_SCOPE, async () => { while ((await drainWebhookOutbox(fga)) > 0 && !stopped) { /* keep draining */ } }) }
    catch (err) { captureError(err, { worker: 'webhooks' }); console.error('[webhooks:drain]', err) }
    finally { running = false }
  }
  const timer = setInterval(() => void tick(), intervalMs)
  return () => { stopped = true; clearInterval(timer) }
}

// ── Fastify plugin (admin CRUD) ─────────────────────────────────────────────

export async function webhooksPlugin(app: FastifyInstance) {
  // Admin-only. Kept local instead of the shared `requireTenantAdmin` because this gate returns
  // 'forbidden' (the shared one returns 'admin only'), and changing the error shape would change the API.
  const requireAdmin = async (req: { user: { sub: string }; tenant: { id: string } }) => {
    const { allowed } = await app.fga.check({ user: `user:${req.user.sub}`, relation: 'admin', object: `tenant:${req.tenant.id}` })
    if (!allowed) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  }

  app.post<{ Body: { url?: string; eventFilter?: string[] | null } }>('/webhooks', async (req, reply) => {
    await requireAdmin(req)
    if (!req.body?.url) return problemFromLegacy(reply, 400, 'url required')
    const created = await createWebhook(req.db, { tenantId: req.tenant.id, plan: req.tenant.plan, userId: req.user.sub, url: req.body.url, eventFilter: req.body.eventFilter ?? null })
    return reply.code(201).send(created) // { id, secret }, the only time the secret is shown
  })

  app.get<{ Querystring: { limit?: string; cursor?: string } }>('/webhooks', async (req, reply) => {
    await requireAdmin(req)
    const cursor = openCursor(req.query?.cursor, req.tenant.id, 'webhooks')
    // no secret in the list
    const page = await listWebhooks(req.db, { limit: limitParam(req.query?.limit), cursor })
    return reply.send({ ...page, nextCursor: sealNext(page.nextCursor, req.tenant.id, 'webhooks') })
  })

  // The on/off switch (JSON Merge Patch). `active` is the only member for now, and anything else is a 400.
  app.patch<{ Params: { id: string }; Body: { active?: unknown } }>('/webhooks/:id', async (req, reply) => {
    await requireAdmin(req)
    const body = req.body as unknown
    const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : []
    if (keys.length !== 1 || keys[0] !== 'active' || typeof (body as { active: unknown }).active !== 'boolean') {
      return problemFromLegacy(reply, 400, 'body must be { "active": boolean }')
    }
    const hook = await setWebhookActive(req.db, req.tenant, { id: req.params.id, active: (body as { active: boolean }).active, actorSub: req.user.sub })
    if (!hook) return problem(reply, 404, 'not_found', 'not found')
    return reply.send(hook)
  })

  app.delete<{ Params: { id: string } }>('/webhooks/:id', async (req, reply) => {
    await requireAdmin(req)
    const ok = await deleteWebhook(req.db, req.params.id)
    if (!ok) return problem(reply, 404, 'not_found', 'not found')
    return reply.code(204).send()
  })
}
