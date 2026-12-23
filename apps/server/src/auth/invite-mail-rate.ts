// Rate limit on invitation mail (create and resend), per tenant and per admin, hourly. Delivery results
// are reported back, so unbounded invites would let an admin probe which addresses accept mail.
// Check it before writing anything: a resend revokes the old token.
import type IORedis from 'ioredis'
import { bumpRateBucket } from '../rate-limit.js'
import { readIntEnv } from '../env-number.js'

export const INVITE_MAIL_WINDOW_S = 3600
const DEFAULT_TENANT_MAX = 100
const DEFAULT_ACTOR_MAX = 30

// Read per call so changes apply without restart. A malformed value throws.
export function inviteMailLimits(env: NodeJS.ProcessEnv = process.env): { tenant: number; actor: number } {
  return {
    tenant: readIntEnv('INVITE_MAIL_TENANT_MAX', env.INVITE_MAIL_TENANT_MAX, DEFAULT_TENANT_MAX),
    actor: readIntEnv('INVITE_MAIL_ACTOR_MAX', env.INVITE_MAIL_ACTOR_MAX, DEFAULT_ACTOR_MAX),
  }
}

/** Takes one unit from both buckets (always both). Returns false when either is spent. */
export async function takeInviteMailBudget(valkey: IORedis, tenantId: string, actorSub: string): Promise<boolean> {
  const max = inviteMailLimits()
  const perTenant = await bumpRateBucket(valkey, `invite-mail-rl:tenant:${tenantId}`, max.tenant, INVITE_MAIL_WINDOW_S)
  const perActor = await bumpRateBucket(valkey, `invite-mail-rl:actor:${tenantId}:${actorSub}`, max.actor, INVITE_MAIL_WINDOW_S)
  return perTenant && perActor
}
