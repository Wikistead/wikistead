// Notice to every active admin that an accepted invite's seat purchase failed. Security class: no
// payload, no fold key, no unsubscribe.
import { renderNotice, type MailContext } from './layout.js'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import { INVITE_SEAT_CHARGE_FAILED_ADMIN_CLASS } from './seat-overage-classes.js'
import { inviteSeatChargeFailedAdminSubject, inviteSeatChargeFailedAdminBody } from './catalog.js'

export const inviteSeatChargeFailedAdminMessage = (ctx: MailContext) => renderNotice(ctx, inviteSeatChargeFailedAdminSubject(ctx.locale), inviteSeatChargeFailedAdminBody(ctx.locale))

export async function buildInviteSeatChargeFailedAdminEmail(
  rows: EmailOutboxRow[], ctx: MailContext,
): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  return { kind: 'send', message: inviteSeatChargeFailedAdminMessage(ctx) }
}

registerEmailBuilder(INVITE_SEAT_CHARGE_FAILED_ADMIN_CLASS, buildInviteSeatChargeFailedAdminEmail)
