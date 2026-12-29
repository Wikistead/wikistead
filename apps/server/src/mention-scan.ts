import type { Sql } from 'postgres'
import type IORedis from 'ioredis'
import type { OpenFgaClient } from '@openfga/sdk'
import { captureError } from '@wikistead/hooks'
import { extractMemberMentions } from '@wikistead/macro-render'
import { pool } from './db/pool.js'
import { withTenantTx } from './db/index.js'
import { claimOutboxBatch, startOutboxDrainWorker } from './db/outbox-lease.js'
import { pageEventDisposition } from './page-disposition.js'
import { subsWhoCanViewPage } from './mention-viewers.js'
import { fanOutMention } from './routes/notifications.js'
import { takeRateBudget } from './rate-limit.js'

// On publish, @mentions in the page body notify only the people newly added.
//
//   1. In the publish transaction (`enqueueBodyMentions`), diff the mentions against the previous
//      published body, read under the page row lock so concurrent publishes serialise. Capped per
//      publish and per author per hour. The overflow count is returned to the author.
//   2. After commit (`drainMentionScanOutbox`), wait until the page is deliverable, keep live members of
//      this tenant who can view the page, and claim each (page, member) in `mention_notices`. The claim,
//      fan-out and outbox delete commit together, so each person is notified once.

export const BODY_MENTION_PUBLISH_CAP = 50
export const BODY_MENTION_HOURLY_CAP = 200
const HOUR_S = 60 * 60
/** The re-mention cool-down: a member told about this page by a body mention within it is not told again. */
export const BODY_MENTION_COOLDOWN = '24 hours'
const NOT_READY_MAX_ATTEMPTS = 6
const NOT_READY_BACKOFF_BASE_S = 5

export const bodyMentionBucketKey = (tenantId: string, actorSub: string): string => `rl:body-mention:${tenantId}:${actorSub}`

// A text that cannot be read notifies nobody. Failing here would undo the publish.
function addedMentions(args: { tenantId: string; pageId: string; previousMd: string | null; nextMd: string }): string[] {
  try {
    const before = new Set(extractMemberMentions(args.previousMd ?? ''))
    return extractMemberMentions(args.nextMd).filter((id) => !before.has(id))
  } catch (e) {
    captureError(e, { worker: 'mention-scan', tenantId: args.tenantId })
    // For a server without error tracking. The message could quote the text, so only the kind of error is named.
    console.error('[mention-scan] could not read the mentions of a page', { pageId: args.pageId, error: e instanceof Error ? e.name : typeof e })
    return []
  }
}

/**
 * Called inside the publish transaction, after the page row is locked and before `published_md` is
 * overwritten. `previousMd` must be read under that lock. Returns the outbox row to drain after commit
 * (null when nobody is new) and how many members were not notified because of the caps.
 */
export async function enqueueBodyMentions(
  tx: Sql,
  args: { tenantId: string; pageId: string; revisionId: string; actorSub: string; previousMd: string | null; nextMd: string; valkey: IORedis },
): Promise<{ outboxId: string | null; notNotified: number }> {
  const added = addedMentions(args)
  if (added.length === 0) return { outboxId: null, notNotified: 0 }
  // Live members of this tenant (RLS-scoped), excluding the author. Document order is kept so the cap
  // drops the last names.
  const rows = await tx<{ id: string }[]>`
    SELECT id FROM members WHERE id = ANY(${added}) AND deactivated_at IS NULL AND sub <> ${args.actorSub}`
  const live = new Set(rows.map((r) => r.id))
  const people = added.filter((id) => live.has(id))
  if (people.length === 0) return { outboxId: null, notNotified: 0 }
  const capped = people.slice(0, BODY_MENTION_PUBLISH_CAP)
  const granted = await takeRateBudget(args.valkey, bodyMentionBucketKey(args.tenantId, args.actorSub), capped.length, BODY_MENTION_HOURLY_CAP, HOUR_S)
  const kept = capped.slice(0, granted)
  const notNotified = people.length - kept.length
  if (kept.length === 0) return { outboxId: null, notNotified }
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO mention_scan_outbox (tenant_id, page_id, revision_id, actor_sub, member_ids)
    VALUES (${args.tenantId}, ${args.pageId}, ${args.revisionId}, ${args.actorSub}, ${kept})
    RETURNING id`
  return { outboxId: row!.id, notNotified }
}

export interface MentionScanRow { id: string; tenant_id: string; page_id: string; actor_sub: string; member_ids: string[]; attempts: number }

/** Drain due rows (or exactly one, by id). Returns rows handled. Exported for tests and for the publish kick. */
export async function drainMentionScanOutbox(fga: OpenFgaClient, opts: { batch?: number; id?: string } = {}): Promise<number> {
  const rows = await claimOutboxBatch<MentionScanRow>({
    table: 'mention_scan_outbox',
    returning: ['id', 'tenant_id', 'page_id', 'actor_sub', 'member_ids', 'attempts'],
    batch: opts.batch ?? 20,
    orderBy: 'next_attempt_at',
    extraDue: opts.id ? pool`AND next_attempt_at <= now() AND id = ${opts.id}` : pool`AND next_attempt_at <= now()`,
  })
  let handled = 0
  for (const row of rows) {
    try { await processMentionScanRow(fga, row); handled++ }
    catch (err) {
      // Leave it claimed so it is retried after the stale window. Its writes commit only with its deletion.
      captureError(err, { worker: 'mention-scan' })
    }
  }
  return handled
}

/** Process one row. Exported so tests can run the same row concurrently. */
export async function processMentionScanRow(fga: OpenFgaClient, row: MentionScanRow): Promise<void> {
  const drop = async () => { await pool`DELETE FROM mention_scan_outbox WHERE id = ${row.id}` }
  // As in the webhook drain, a private page is never announced. A page whose page#space tuple is not
  // written yet (first publish writes it after commit) is retried and not dropped.
  const disp = await pageEventDisposition(fga, { pageId: row.page_id })
  if (disp === 'suppress') return drop()
  if (disp === 'not-ready') {
    if (row.attempts + 1 >= NOT_READY_MAX_ATTEMPTS) {
      console.warn('[mention-scan] page never became deliverable; dropping', { id: row.id, pageId: row.page_id })
      return drop()
    }
    const backoff = NOT_READY_BACKOFF_BASE_S * Math.pow(2, row.attempts)
    await pool`UPDATE mention_scan_outbox SET attempts = attempts + 1, claimed_at = NULL, next_attempt_at = now() + (${backoff} || ' seconds')::interval WHERE id = ${row.id}`
    return
  }
  // Resolve on the tenant's handle: other tenants' ids, removed or suspended members and the author drop
  // out. A trashed or purged page announces nothing.
  const resolved = await withTenantTx(row.tenant_id, async (tx) => {
    const [page] = await tx<{ space_id: string }[]>`SELECT space_id FROM pages WHERE id = ${row.page_id} AND deleted_root_id IS NULL`
    if (!page) return null
    const members = await tx<{ id: string; sub: string }[]>`
      SELECT id, sub FROM members WHERE id = ANY(${row.member_ids}) AND deactivated_at IS NULL AND sub <> ${row.actor_sub}`
    return { spaceId: page.space_id, members }
  })
  if (!resolved || resolved.members.length === 0) return drop()
  // Authorization outside any transaction, with the same helper as comment mentions. Fails closed.
  const viewers = await subsWhoCanViewPage(fga, row.page_id, resolved.members.map((m) => m.sub))
  const allowed = resolved.members.filter((m) => viewers.has(m.sub))
  await withTenantTx(row.tenant_id, async (tx) => {
    // Delete the row first: a concurrent drain of the same row blocks here, then finds it gone.
    const mine = await tx`DELETE FROM mention_scan_outbox WHERE id = ${row.id} RETURNING id`
    if (mine.length === 0 || allowed.length === 0) return
    // Per-(page, member) claim: a new row wins, an existing one only after the cool-down. ON CONFLICT DO
    // UPDATE locks the row, so of two racing drains the second loses.
    const won = await tx<{ member_id: string }[]>`
      INSERT INTO mention_notices (tenant_id, page_id, member_id)
      SELECT ${row.tenant_id}, ${row.page_id}, unnest(${allowed.map((m) => m.id)}::text[])
      ON CONFLICT (tenant_id, page_id, member_id) DO UPDATE SET notified_at = now()
        WHERE mention_notices.notified_at < now() - ${BODY_MENTION_COOLDOWN}::interval
      RETURNING member_id`
    const winners = new Set(won.map((w) => w.member_id))
    const subs = allowed.filter((m) => winners.has(m.id)).map((m) => m.sub)
    if (subs.length === 0) return
    await fanOutMention(tx, { tenantId: row.tenant_id, pageId: row.page_id, spaceId: resolved.spaceId, actor: `user:${row.actor_sub}`, recipientSubs: subs, source: 'body' })
  })
}

/**
 * Drain this row right after publish (after commit and the page#space write). Never throws. On failure
 * the background worker picks the row up.
 */
export async function kickMentionScan(fga: OpenFgaClient, outboxId: string): Promise<void> {
  try { await drainMentionScanOutbox(fga, { id: outboxId, batch: 1 }) }
  catch (err) { captureError(err, { worker: 'mention-scan' }) }
}

// Background sweep for rows the kick could not finish. Started from the server entry.
export function startMentionScanWorker(fga: OpenFgaClient, intervalMs: number): () => void {
  return startOutboxDrainWorker(() => drainMentionScanOutbox(fga), intervalMs, 'mention-scan')
}
