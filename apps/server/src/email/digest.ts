// The daily digest of watch notifications (mentions are emailed immediately and never appear here).
//
// Producer: an hourly tick that runs at EMAIL_DIGEST_HOUR in EMAIL_DIGEST_TZ (default 08 UTC). An
// advisory lock serializes replicas, and `email_digest_last_at` keeps it to once a day.
//
// Builder: suppressed items (no longer visible to the recipient) are marked emailed without being
// included. Not-ready items wait for the next digest and the rest are included. Items are marked before
// sending, so a send failure can lose one digest but never re-sends an item.
import { fgaClient } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { acquireTenantDb, registry, listActiveTenantIds } from '../db/index.js'
import { pageEventDisposition } from '../page-disposition.js'
// The same event-type union fanOutFeedEvent (routes/notifications.ts) writes.
import { EVENT_TYPE_LABELS, type FeedEventType } from '@wikistead/i18n-shared'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import { startOutboxDrainWorker } from '../db/outbox-lease.js'
import { brandName, renderMail, type MailContext } from './layout.js'
import { digestSubject, openLabel, stopEmails, stopEmailsLabel, updatedFallback } from './catalog.js'
import type { Lang } from '../locale.js'
import { readIntEnv } from '../env-number.js'

const DIGEST_PRODUCER_LOCK = 547_004

// One producer pass: enqueue at most one digest job per eligible member. members and notifications
// have RLS, so each tenant is read in its own short transaction. An advisory lock on an outer
// connection serializes the pass across replicas.
export async function produceDigestJobs(log: (m: string) => void = () => {}): Promise<number> {
  return (await pool.begin(async (lockTx) => {
    await lockTx`SELECT pg_advisory_xact_lock(${DIGEST_PRODUCER_LOCK})`
    // Excludes workspaces that are being removed.
    const tenants = await listActiveTenantIds(pool)
    let produced = 0
    const { withTenantTx } = await import('../db/index.js')
    for (const { id: tenantId } of tenants) {
      const rows = await withTenantTx(tenantId, async (tx) => tx<{ sub: string }[]>`
        SELECT m.sub FROM members m
        WHERE m.email_digest = true
          AND COALESCE(m.notifications_enabled, true)
          AND m.email IS NOT NULL
          AND (m.email_digest_last_at IS NULL OR m.email_digest_last_at < now() - interval '20 hours')
          AND EXISTS (
            SELECT 1 FROM notifications n JOIN feed_events f ON f.id = n.event_id
            WHERE n.member_sub = m.sub AND n.emailed_at IS NULL
              AND f.event_type <> 'mention')
          AND NOT EXISTS (
            SELECT 1 FROM email_outbox o
            WHERE o.tenant_id = ${tenantId} AND o.member_sub = m.sub AND o.class = 'digest')`).catch(() => [] as { sub: string }[])
      for (const r of rows) {
        await withTenantTx(tenantId, async (tx) => {
          await tx`INSERT INTO email_outbox (tenant_id, member_sub, class) VALUES (${tenantId}, ${r.sub}, 'digest')`
          await tx`UPDATE members SET email_digest_last_at = now() WHERE sub = ${r.sub}`
        })
        produced += 1
      }
    }
    if (produced > 0) log(`digest producer: enqueued ${produced} job(s)`)
    return produced
  })) as number
}

const DIGEST_ITEM_CAP = 100

// A translated label for the event type, never the raw identifier. Labels are shared with the web
// app via `@wikistead/i18n-shared`. Unknown types get a generic "updated" label.
function said(eventType: string, lang: Lang): string {
  return EVENT_TYPE_LABELS[lang][eventType as FeedEventType] ?? updatedFallback(lang)
}

export const digestMessage = (ctx: MailContext, d: { items: { meta: string; title: string; href: string }[]; unsubUrl: string }) => ({
  ...renderMail({
    branding: ctx.branding, baseUrl: ctx.baseUrl, lang: ctx.locale,
    subject: `[${brandName(ctx.branding)}] ${digestSubject(ctx.locale, d.items.length)}`,
    blocks: [{ list: d.items }],
    footer: { unsubscribe: { label: stopEmailsLabel(ctx.locale), url: d.unsubUrl, line: stopEmails(ctx.locale, d.unsubUrl) } },
  }),
  headers: { 'List-Unsubscribe': `<${d.unsubUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
})

export async function buildDigestEmail(rows: EmailOutboxRow[], ctx: MailContext): Promise<EmailBuildResult> {
  const memberSub = rows[0]!.member_sub
  const tenant = await registry.findById(ctx.tenantId)
  if (!tenant) return { kind: 'skip', reason: 'tenant gone' }
  const db = await acquireTenantDb(tenant)
  try {
    const raw = await db.sql<{ nid: string; id: string; event_type: string; page_id: string | null; space_id: string | null; actor: string; created_at: Date }[]>`
      SELECT n.id AS nid, f.id, f.event_type, f.page_id, f.space_id, f.actor, f.created_at
      FROM notifications n JOIN feed_events f ON f.id = n.event_id
      WHERE n.member_sub = ${memberSub} AND n.emailed_at IS NULL AND f.event_type <> 'mention'
      ORDER BY f.created_at ASC LIMIT ${DIGEST_ITEM_CAP}`
    if (raw.length === 0) return { kind: 'skip', reason: 'empty digest (nothing new)' }

    // Stage 1: per-page disposition. Suppressed items are consumed, not-ready items wait.
    const dispByPage = new Map<string, 'suppress' | 'deliver' | 'not-ready'>()
    for (const pid of new Set(raw.filter((r) => r.page_id).map((r) => r.page_id!))) {
      dispByPage.set(pid, await pageEventDisposition(fgaClient, { pageId: pid }))
    }
    const consumed: string[] = [] // notification ids marked emailed but not included
    const candidates: (typeof raw)[number][] = []
    for (const r of raw) {
      const d = r.page_id ? dispByPage.get(r.page_id)! : 'deliver'
      if (d === 'not-ready') continue // carries over, blocks nothing
      if (d === 'suppress') { consumed.push(r.nid); continue }
      candidates.push(r)
    }

    // Stage 2: the same visibility check the inbox uses. Items that fail it are consumed.
    const { gateEvents } = await import('../routes/notifications.js')
    const gated = candidates.length
      ? await gateEvents(db, fgaClient, `user:${memberSub}`, candidates.map((r) => ({ id: r.id, event_type: r.event_type, page_id: r.page_id, space_id: r.space_id, actor: r.actor, created_at: r.created_at })))
      : []
    const gatedIds = new Set(gated.map((g) => g.id))
    for (const c of candidates) if (!gatedIds.has(c.id)) consumed.push(c.nid)

    const confirmedNids = candidates.filter((c) => gatedIds.has(c.id)).map((c) => c.nid)
    // Mark before sending so an item is never sent twice.
    const stamp = [...consumed, ...confirmedNids]
    if (stamp.length) await db.sql`UPDATE notifications SET emailed_at = now() WHERE id = ANY(${stamp})`

    if (gated.length === 0) return { kind: 'skip', reason: 'empty after confirmation' }
    // The drain logs the specific cause once per workspace.
    if (!ctx.baseUrl) return { kind: 'skip', reason: 'no address for this workspace — refusing to improvise links' }

    // Event label, current title and link only. Never page content or diffs.
    const lines = gated.map((g) => {
      const link = g.pageId ? `${ctx.baseUrl}/p/${g.pageId}` : `${ctx.baseUrl}/`
      return { meta: said(g.eventType, ctx.locale), title: g.title || openLabel(ctx.locale), href: link }
    })
    // The unsubscribe token's action must be `digest`. An `immediate` token would stop mention
    // emails instead.
    const { mintUnsubToken } = await import('@wikistead/auth')
    const unsubToken = await mintUnsubToken(
      { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: readIntEnv('UNSUB_TOKEN_TTL_S', process.env.UNSUB_TOKEN_TTL_S, 30 * 86400, { min: 0 }) },
      { tenantId: ctx.tenantId, sub: rows[0]!.member_sub, action: 'digest' },
    )
    const unsubUrl = `${ctx.baseUrl}/api/email/unsubscribe?token=${encodeURIComponent(unsubToken)}`
    return { kind: 'send', message: digestMessage(ctx, { items: lines, unsubUrl }) }
  } finally {
    await db.release()
  }
}

registerEmailBuilder('digest', buildDigestEmail)

// Ticks hourly and runs the producer when the local hour matches EMAIL_DIGEST_HOUR. Started by the
// server entry point, and tests call produceDigestJobs directly.
export function startDigestProducerWorker(log: (m: string) => void, intervalMs = 3_600_000): () => void {
  const due = (): boolean => {
    const hour = readIntEnv('EMAIL_DIGEST_HOUR', process.env.EMAIL_DIGEST_HOUR, 8, { min: 0 })
    const tz = process.env.EMAIL_DIGEST_TZ?.trim() || 'UTC'
    const nowHour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: tz }).format(new Date()))
    return nowHour === hour
  }
  return startOutboxDrainWorker(async () => (due() ? produceDigestJobs(log) : 0), intervalMs)
}
