// The mails of a workspace's removal, sent to every administrator.
//
// Transactional, like account-deletion-builder.ts: no unsubscribe and no fold key. The purge date is read from
// `tenants.deleted_at` at send time, so reminders show the current date.
//
// These classes are exempt from the removal freeze in `claimOutboxBatch` (see workspace-removal-classes.ts).
import { pool } from '../db/pool.js'
import { renderNotice, type MailContext } from './layout.js'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import { formatNoticeTime } from './notice-time.js'
import { WORKSPACE_REMOVAL_REQUESTED_CLASS, WORKSPACE_REMOVAL_REMINDER_CLASS, WORKSPACE_REMOVAL_RESTORED_CLASS } from './workspace-removal-classes.js'
import { WORKSPACE_REMOVAL_GRACE_DAYS } from '../workspace-removal-window.js'
import type { Lang } from '../locale.js'
import {
  workspaceRemovalRequestedSubject, workspaceRemovalRequestedBody, workspaceRemovalReminderSubject, workspaceRemovalReminderBody,
  workspaceRemovalRestoredSubject, workspaceRemovalRestoredBody, workspaceRemovalOpenLabel,
} from './catalog.js'

/** The removal's own state: `deleted_at` is NULL when no removal stands (restored, or swept). */
async function removalStartedAt(tenantId: string): Promise<Date | null> {
  const [row] = await pool<{ deleted_at: Date | null }[]>`SELECT deleted_at FROM tenants WHERE id = ${tenantId}`
  return row?.deleted_at ? new Date(row.deleted_at) : null
}

const compose = (ctx: MailContext, subject: string, body: string) => renderNotice(ctx, subject, body, {
  button: ctx.baseUrl ? { label: workspaceRemovalOpenLabel(ctx.locale), href: `${ctx.baseUrl.replace(/\/$/, '')}/admin/workspace` } : undefined,
})

const purgeDate = (startedAt: Date, locale: Lang): string =>
  formatNoticeTime(new Date(startedAt.getTime() + WORKSPACE_REMOVAL_GRACE_DAYS * 86_400_000), locale)

export const workspaceRemovalRequestedMessage = (ctx: MailContext, startedAt: Date) =>
  compose(ctx, workspaceRemovalRequestedSubject(ctx.locale), workspaceRemovalRequestedBody(ctx.locale, purgeDate(startedAt, ctx.locale)))
export const workspaceRemovalReminderMessage = (ctx: MailContext, startedAt: Date) =>
  compose(ctx, workspaceRemovalReminderSubject(ctx.locale), workspaceRemovalReminderBody(ctx.locale, purgeDate(startedAt, ctx.locale)))
export const workspaceRemovalRestoredMessage = (ctx: MailContext) =>
  compose(ctx, workspaceRemovalRestoredSubject(ctx.locale), workspaceRemovalRestoredBody(ctx.locale))

export async function buildWorkspaceRemovalRequestedEmail(rows: EmailOutboxRow[], ctx: MailContext): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  const at = await removalStartedAt(ctx.tenantId)
  // The removal was cancelled before sending.
  if (!at) return { kind: 'skip', reason: 'no removal stands' }
  return { kind: 'send', message: workspaceRemovalRequestedMessage(ctx, at) }
}

export async function buildWorkspaceRemovalReminderEmail(rows: EmailOutboxRow[], ctx: MailContext): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  const at = await removalStartedAt(ctx.tenantId)
  if (!at) return { kind: 'skip', reason: 'no removal stands' }
  return { kind: 'send', message: workspaceRemovalReminderMessage(ctx, at) }
}

export async function buildWorkspaceRemovalRestoredEmail(rows: EmailOutboxRow[], ctx: MailContext): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  // Scheduled for removal again before sending, so the restore notice is stale.
  if (await removalStartedAt(ctx.tenantId)) return { kind: 'skip', reason: 'a removal stands again' }
  return { kind: 'send', message: workspaceRemovalRestoredMessage(ctx) }
}

registerEmailBuilder(WORKSPACE_REMOVAL_REQUESTED_CLASS, buildWorkspaceRemovalRequestedEmail)
registerEmailBuilder(WORKSPACE_REMOVAL_REMINDER_CLASS, buildWorkspaceRemovalReminderEmail)
registerEmailBuilder(WORKSPACE_REMOVAL_RESTORED_CLASS, buildWorkspaceRemovalRestoredEmail)
