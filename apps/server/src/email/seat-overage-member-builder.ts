// The notice to a member suspended by a seat reduction. A security class: no unsubscribe, no fold
// key, and no content on the row. It is sent to a deactivated recipient by design (see
// `DELIVER_TO_DEACTIVATED` in outbox.ts). The builder skips it if the member was restored before sending.
import { renderNotice, type MailContext } from './layout.js'
import { registerEmailBuilder, type EmailBuildResult, type EmailOutboxRow } from './outbox.js'
import { SEAT_OVERAGE_FROZEN_MEMBER_CLASS } from './seat-overage-classes.js'
import { withTenantTx } from '../db/with-tenant.js'
import { seatOverageFrozenMemberSubject, seatOverageFrozenMemberBody } from './catalog.js'

export const seatOverageFrozenMemberMessage = (ctx: MailContext) => renderNotice(ctx, seatOverageFrozenMemberSubject(ctx.locale), seatOverageFrozenMemberBody(ctx.locale))

export async function buildSeatOverageFrozenMemberEmail(
  rows: EmailOutboxRow[], ctx: MailContext,
): Promise<EmailBuildResult> {
  if (rows.length === 0) return { kind: 'skip', reason: 'no rows' }
  const [m] = await withTenantTx(ctx.tenantId, (sql) => sql<{ deactivation_reason: string | null }[]>`
    SELECT deactivation_reason FROM members WHERE tenant_id = ${ctx.tenantId} AND sub = ${rows[0]!.member_sub}`)
  if (!m || m.deactivation_reason !== 'downgrade_freeze') return { kind: 'skip', reason: 'restored' }
  return { kind: 'send', message: seatOverageFrozenMemberMessage(ctx) }
}

registerEmailBuilder(SEAT_OVERAGE_FROZEN_MEMBER_CLASS, buildSeatOverageFrozenMemberEmail)
