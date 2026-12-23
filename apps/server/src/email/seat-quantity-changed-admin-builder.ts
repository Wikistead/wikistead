// Notice to every active admin that the paid seat count changed via POST /billing/seats. Security
// class like seat-overage-admin-builder.ts (no payload, fold key or unsubscribe), but sent on every
// change, so it does not re-check member state.
import { renderNotice, type MailContext } from './layout.js'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import { SEAT_QUANTITY_CHANGED_ADMIN_CLASS } from './seat-overage-classes.js'
import { seatQuantityChangedAdminSubject, seatQuantityChangedAdminBody } from './catalog.js'

export const seatQuantityChangedAdminMessage = (ctx: MailContext) => renderNotice(ctx, seatQuantityChangedAdminSubject(ctx.locale), seatQuantityChangedAdminBody(ctx.locale))

export async function buildSeatQuantityChangedAdminEmail(
  rows: EmailOutboxRow[], ctx: MailContext,
): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  return { kind: 'send', message: seatQuantityChangedAdminMessage(ctx) }
}

registerEmailBuilder(SEAT_QUANTITY_CHANGED_ADMIN_CLASS, buildSeatQuantityChangedAdminEmail)
