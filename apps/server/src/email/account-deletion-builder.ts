// Mails for a member's own account-deletion request. Transactional: no unsubscribe, no fold key, no
// link (cancelling is done by signing in). The purge date is the row's `created_at` plus the grace,
// because the row is written in the same transaction that sets `deletion_due_at`.
import { renderNotice, type MailContext } from './layout.js'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import {
  accountDeletionScheduledSubject, accountDeletionScheduledBody,
  accountDeletionBlockedSubject, accountDeletionBlockedSoleAdminBody, accountDeletionBlockedSoleMemberBody, accountDeletionBlockedAdminBody,
} from './catalog.js'
import {
  ACCOUNT_DELETION_SCHEDULED_CLASS, ACCOUNT_DELETION_BLOCKED_SOLE_ADMIN_CLASS, ACCOUNT_DELETION_BLOCKED_SOLE_MEMBER_CLASS, ACCOUNT_DELETION_BLOCKED_ADMIN_NOTICE_CLASS,
} from './account-deletion-classes.js'
import { formatNoticeTime } from './notice-time.js'
import { ACCOUNT_DELETION_GRACE_DAYS } from '../auth/account-deletion.js'

/** The date the confirmation promises: the request's own time plus the grace. */
export function purgeDateOf(row: Pick<EmailOutboxRow, 'created_at'> | undefined): Date | null {
  const at = row?.created_at ? new Date(row.created_at) : null
  if (!at || Number.isNaN(at.getTime())) return null
  return new Date(at.getTime() + ACCOUNT_DELETION_GRACE_DAYS * 86_400_000)
}

export async function buildAccountDeletionScheduledEmail(rows: EmailOutboxRow[], ctx: MailContext): Promise<EmailBuildResult> {
  // The newest row is the current request.
  const row = rows[rows.length - 1]
  const due = purgeDateOf(row)
  // Without a date the mail would be misleading, so skip it.
  if (!due) return { kind: 'skip', reason: 'no request time on the row' }
  return {
    kind: 'send',
    message: renderNotice(ctx, accountDeletionScheduledSubject(ctx.locale), accountDeletionScheduledBody(ctx.locale, formatNoticeTime(due, ctx.locale))),
  }
}

export async function buildAccountDeletionBlockedSoleAdminEmail(rows: EmailOutboxRow[], ctx: MailContext): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  return { kind: 'send', message: renderNotice(ctx, accountDeletionBlockedSubject(ctx.locale), accountDeletionBlockedSoleAdminBody(ctx.locale)) }
}

export async function buildAccountDeletionBlockedSoleMemberEmail(rows: EmailOutboxRow[], ctx: MailContext): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  return { kind: 'send', message: renderNotice(ctx, accountDeletionBlockedSubject(ctx.locale), accountDeletionBlockedSoleMemberBody(ctx.locale)) }
}

export async function buildAccountDeletionBlockedAdminNoticeEmail(rows: EmailOutboxRow[], ctx: MailContext): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  return { kind: 'send', message: renderNotice(ctx, accountDeletionBlockedSubject(ctx.locale), accountDeletionBlockedAdminBody(ctx.locale)) }
}

registerEmailBuilder(ACCOUNT_DELETION_SCHEDULED_CLASS, buildAccountDeletionScheduledEmail)
registerEmailBuilder(ACCOUNT_DELETION_BLOCKED_SOLE_ADMIN_CLASS, buildAccountDeletionBlockedSoleAdminEmail)
registerEmailBuilder(ACCOUNT_DELETION_BLOCKED_SOLE_MEMBER_CLASS, buildAccountDeletionBlockedSoleMemberEmail)
registerEmailBuilder(ACCOUNT_DELETION_BLOCKED_ADMIN_NOTICE_CLASS, buildAccountDeletionBlockedAdminNoticeEmail)
