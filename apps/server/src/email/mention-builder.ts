// The 'mention' email class: one message per fold group (same recipient, same page), behind two gates.
//   1. Page disposition. `not-ready` suppresses without retrying, so draft mentions stay in-app.
//   2. gateEvents, the same recipient check the inbox uses. A deny suppresses and is never retried.
// The body is title and link only, since email is outside the product's access control. Without a
// base URL the message is skipped, so no guessed link is ever sent.
import { fgaClient } from '@wikistead/authz'
import { mintUnsubToken } from '@wikistead/auth'
import { acquireTenantDb, registry } from '../db/index.js'
import { pageEventDisposition } from '../page-disposition.js'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import { renderNotice, type MailContext } from './layout.js'
import { andMore, mentionSentence, mentionSubject, openThePage, stopEmails, stopEmailsLabel, untitledPage } from './catalog.js'
import { readIntEnv } from '../env-number.js'

/** Title and link only, never the comment body or an excerpt. */
export const mentionMessage = (ctx: MailContext, m: { title: string; more: string; link: string; unsubUrl: string }) => ({
  ...renderNotice(ctx, mentionSubject(ctx.locale, m.title, m.more), (v) => mentionSentence(ctx.locale, v(m.title), m.more), {
    button: { label: openThePage(ctx.locale), href: m.link },
    footer: { unsubscribe: { label: stopEmailsLabel(ctx.locale), url: m.unsubUrl, line: stopEmails(ctx.locale, m.unsubUrl) } },
  }),
  headers: { 'List-Unsubscribe': `<${m.unsubUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
})

export async function buildMentionEmail(rows: EmailOutboxRow[], ctx: MailContext): Promise<EmailBuildResult> {
  const ids = rows.map((r) => r.notification_id).filter((v): v is string => v != null)
  if (ids.length === 0) return { kind: 'skip', reason: 'no notification ids on mention rows' }
  const tenant = await registry.findById(ctx.tenantId)
  if (!tenant) return { kind: 'skip', reason: 'tenant gone' }
  const db = await acquireTenantDb(tenant)
  try {
    // The parent notification rows are the only source. If they are gone there is nothing to send.
    const raw = await db.sql<{ id: string; event_type: string; page_id: string | null; space_id: string | null; actor: string; created_at: Date; member_sub: string }[]>`
      SELECT f.id, f.event_type, f.page_id, f.space_id, f.actor, f.created_at, n.member_sub
      FROM notifications n JOIN feed_events f ON f.id = n.event_id
      WHERE n.id = ANY(${ids})`
    if (raw.length === 0) return { kind: 'skip', reason: 'parent notification rows gone' }
    const pageId = raw[0]!.page_id
    if (!pageId) return { kind: 'skip', reason: 'mention without a page' }

    // Gate 1: page disposition. not-ready suppresses for mentions.
    const disp = await pageEventDisposition(fgaClient, { pageId })
    if (disp !== 'deliver') return { kind: 'skip', reason: `page disposition ${disp} (draft/private mentions stay in-app)` }

    // Gate 2: the recipient's live row and FGA view, as in the inbox.
    const gated = await (await import('../routes/notifications.js')).gateEvents(
      db, fgaClient, `user:${rows[0]!.member_sub}`,
      raw.map((r) => ({ id: r.id, event_type: r.event_type, page_id: r.page_id, space_id: r.space_id, actor: r.actor, created_at: r.created_at })),
    )
    if (gated.length === 0) return { kind: 'skip', reason: 'recipient view denied at send time (suppress, never retry)' }

    // The drain logs which address setting is missing, so this reason stays generic.
    if (!ctx.baseUrl) return { kind: 'skip', reason: 'no address for this workspace — refusing to improvise a link' }
    const title = gated[0]!.title ?? untitledPage(ctx.locale)
    const link = `${ctx.baseUrl}/p/${pageId}`
    const more = gated.length > 1 ? andMore(ctx.locale, gated.length - 1) : ''
    // RFC 8058 unsubscribe: a tenant-bound token in the link. GET confirms, and the one-click POST
    // turns off this member's email_immediate preference.
    const unsubToken = await mintUnsubToken(
      { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: readIntEnv('UNSUB_TOKEN_TTL_S', process.env.UNSUB_TOKEN_TTL_S, 30 * 86400, { min: 0 }) },
      { tenantId: ctx.tenantId, sub: rows[0]!.member_sub, action: 'immediate' },
    )
    const unsubUrl = `${ctx.baseUrl}/api/email/unsubscribe?token=${encodeURIComponent(unsubToken)}`
    return { kind: 'send', message: mentionMessage(ctx, { title, more, link, unsubUrl }) }
  } finally {
    await db.release()
  }
}

registerEmailBuilder('mention', buildMentionEmail)
