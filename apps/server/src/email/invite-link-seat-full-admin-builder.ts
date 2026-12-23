// The notice to every active admin that somebody tried to join through the workspace
// invite link while no paid seat was free. Same class shape as invite-seat-charge-failed-admin-builder.ts
// (payload-free, no fold key, no unsubscribe): nobody else is present to see the refusal.
import { renderNotice, type MailContext } from './layout.js'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import { INVITE_LINK_SEAT_FULL_ADMIN_CLASS } from './seat-overage-classes.js'
import { inviteLinkSeatFullAdminSubject, inviteLinkSeatFullAdminBody } from './catalog.js'

export const inviteLinkSeatFullAdminMessage = (ctx: MailContext) => renderNotice(ctx, inviteLinkSeatFullAdminSubject(ctx.locale), inviteLinkSeatFullAdminBody(ctx.locale))

export async function buildInviteLinkSeatFullAdminEmail(
  rows: EmailOutboxRow[], ctx: MailContext,
): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  return { kind: 'send', message: inviteLinkSeatFullAdminMessage(ctx) }
}

registerEmailBuilder(INVITE_LINK_SEAT_FULL_ADMIN_CLASS, buildInviteLinkSeatFullAdminEmail)
