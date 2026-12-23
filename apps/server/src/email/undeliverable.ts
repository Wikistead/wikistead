// The tenant's record that mail to an address could not be delivered.
//
// Set by the send path when the suppression list refuses an invitation or password reset, and by the SES events endpoint
// when a mail bounces. Both draw from the same per-tenant daily budget of new marks. Over budget, the mark is dropped but
// the send is still suppressed. Only invitations and password resets create marks.
//
// The mark records only "not delivered", never the reason or source.
import type IORedis from 'ioredis'
import type { Sql } from 'postgres'
import { bumpRateBucket } from '../rate-limit.js'
import { withTenantTx } from '../db/index.js'

export const MARKS_PER_TENANT_PER_DAY = 50
const DAY_S = 24 * 60 * 60

/** Spends one unit of the tenant's daily budget of new marks. False when it is spent. */
export async function takeMarkBudget(valkey: IORedis, tenantId: string): Promise<boolean> {
  const day = new Date().toISOString().slice(0, 10)
  return bumpRateBucket(valkey, `mail-mark:${tenantId}:${day}`, MARKS_PER_TENANT_PER_DAY, DAY_S)
}

/** An invitation's mark, on the caller's own (still open) request connection. */
export async function markInviteUndeliverable(sql: Sql, valkey: IORedis, tenantId: string, by: { tokenHash: string } | { id: string }): Promise<void> {
  if (!(await takeMarkBudget(valkey, tenantId))) return
  if ('tokenHash' in by) await sql`UPDATE invites SET mail_undeliverable_at = now() WHERE token_hash = ${by.tokenHash}`
  else await sql`UPDATE invites SET mail_undeliverable_at = now() WHERE id = ${by.id}`
}

/**
 * A member's mark. The password reset send outlives the request and `req.db`, so this opens its own tenant transaction.
 * Errors are reported only as a failed mark.
 */
export async function markMemberUndeliverable(valkey: IORedis, tenantId: string, sub: string): Promise<void> {
  if (!(await takeMarkBudget(valkey, tenantId))) return
  await withTenantTx(tenantId, async (sql) => { await sql`UPDATE members SET mail_undeliverable_at = now() WHERE sub = ${sub}` })
}
