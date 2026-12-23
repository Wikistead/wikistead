// Tells a workspace's admins that a seat reduction suspended members. A security class with no
// content and no fold key. Skipped if no member is still suspended at send time.
import { renderNotice, type MailContext } from './layout.js'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import { SEAT_OVERAGE_FROZEN_ADMIN_CLASS } from './seat-overage-classes.js'
import { withTenantTx } from '../db/with-tenant.js'
import { seatOverageFrozenAdminSubject, seatOverageFrozenAdminBody } from './catalog.js'

export const seatOverageFrozenAdminMessage = (ctx: MailContext) => renderNotice(ctx, seatOverageFrozenAdminSubject(ctx.locale), seatOverageFrozenAdminBody(ctx.locale))

export async function buildSeatOverageFrozenAdminEmail(
  rows: EmailOutboxRow[], ctx: MailContext,
): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  const still = await withTenantTx(ctx.tenantId, (sql) => sql<{ one: number }[]>`
    SELECT 1 AS one FROM members WHERE tenant_id = ${ctx.tenantId} AND deactivation_reason = 'downgrade_freeze' LIMIT 1`)
  if (still.length === 0) return { kind: 'skip', reason: 'restored' }
  return { kind: 'send', message: seatOverageFrozenAdminMessage(ctx) }
}

registerEmailBuilder(SEAT_OVERAGE_FROZEN_ADMIN_CLASS, buildSeatOverageFrozenAdminEmail)
