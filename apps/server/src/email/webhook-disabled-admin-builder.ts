// Tells every tenant admin that a webhook was disabled after failing for about a day. No fold key and
// no unsubscribe. The row only stores the webhook id (in `notification_id`), and the URL and last error
// are read at send time in a tenant transaction.
import { withTenantTx } from '../db/with-tenant.js'
import { pool } from '../db/pool.js'
import { renderNotice, type MailContext } from './layout.js'
import { formatNoticeTime } from './notice-time.js'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import { WEBHOOK_DISABLED_ADMIN_CLASS } from './webhook-disabled-classes.js'
import { webhookDisabledAdminSubject, webhookDisabledAdminBody, webhookDisabledAdminOpenLabel } from './catalog.js'

export const webhookDisabledAdminMessage = (ctx: MailContext, hook: { url: string; since: Date; lastFailure: string | null }) =>
  renderNotice(ctx, webhookDisabledAdminSubject(ctx.locale), webhookDisabledAdminBody(ctx.locale, hook.url, formatNoticeTime(hook.since, ctx.locale), hook.lastFailure ?? '?'), {
    button: ctx.baseUrl ? { label: webhookDisabledAdminOpenLabel(ctx.locale), href: `${ctx.baseUrl.replace(/\/$/, '')}/admin/webhooks` } : undefined,
  })

export async function buildWebhookDisabledAdminEmail(
  rows: EmailOutboxRow[], ctx: MailContext,
): Promise<EmailBuildResult> {
  const webhookId = rows[0]?.notification_id
  if (!webhookId) return { kind: 'skip', reason: 'no webhook id' }
  const hook = await withTenantTx(ctx.tenantId, async (tx) => (await tx<{ url: string; active: boolean; disabled_at: Date | null; last_failure: string | null }[]>`
    SELECT url, active, disabled_at, last_failure FROM webhooks WHERE id = ${webhookId}`)[0])
  if (!hook) return { kind: 'skip', reason: 'webhook gone' }
  // Re-enabled before sending: nothing to report.
  if (hook.active) return { kind: 'skip', reason: 'webhook is on again' }
  // When failures began: the first attempt of the earliest abandoned delivery (kept 7 days), else the disable time.
  const [first] = await pool<{ at: Date | null }[]>`
    SELECT min(first_attempt_at) AS at FROM webhook_deliveries WHERE webhook_id = ${webhookId} AND tenant_id = ${ctx.tenantId} AND status = 'failed'`
  const since = first?.at ?? hook.disabled_at ?? new Date()
  return { kind: 'send', message: webhookDisabledAdminMessage(ctx, { url: hook.url, since, lastFailure: hook.last_failure }) }
}

registerEmailBuilder(WEBHOOK_DISABLED_ADMIN_CLASS, buildWebhookDisabledAdminEmail)
