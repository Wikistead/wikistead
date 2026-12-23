// Address proof for password sign-up through an emailed invite. The invited address becomes the sign-in
// name, but the link can be copied or forwarded, so a one-time code is mailed to the address first.
// Not required without an address, for the operator's recovery invite, or on a self-hosted deployment
// that cannot send mail. Everything is keyed by the current token hash, so a reissue resets the codes
// and budgets. Wrong codes per link are capped (NIST SP 800-63B §5.2.2).
import { createHash, randomInt } from 'node:crypto'
import type IORedis from 'ioredis'

/** Code lifetime. The mail says "15 minutes" (catalog `inviteCodeExpiry`). */
export const INVITE_CODE_TTL_S = 15 * 60
/** Codes valid at once, so a new send does not cancel the one in the invitee's inbox. */
export const INVITE_CODE_LIVE = 3
/** Wrong codes per link before password sign-up is closed until reissue. */
export const INVITE_CODE_MAX_FAILURES = 20
/** Code mails per link per hour. */
export const INVITE_CODE_MAX_SENDS = 5
const SEND_WINDOW_S = 60 * 60
// The failure budget lasts as long as the link.
const FAILURE_WINDOW_S = 30 * 24 * 60 * 60

const k = (tenantId: string, tokenHash: string) => `invite:addrcode:${tenantId}:${tokenHash}`
const liveKey = (tenantId: string, tokenHash: string) => `${k(tenantId, tokenHash)}:live`
const codeKey = (tenantId: string, tokenHash: string, d: string) => `${k(tenantId, tokenHash)}:code:${d}`
const failKey = (tenantId: string, tokenHash: string) => `${k(tenantId, tokenHash)}:fails`
const sendKey = (tenantId: string, tokenHash: string) => `rl:invite:addrcode:send:${tenantId}:${tokenHash}`
const digest = (tokenHash: string, code: string) => createHash('sha256').update(`${tokenHash}:${code}`).digest('hex')

// SET NX EX and INCR in one transaction, so a counter never lacks an expiry.
async function bump(valkey: IORedis, key: string, windowS: number): Promise<number> {
  const res = await valkey.multi().set(key, '0', 'EX', windowS, 'NX').incr(key).exec()
  const n = Number(res?.[1]?.[1])
  if (!Number.isFinite(n)) throw new Error('valkey counter failed')
  return n
}

let mailRequiredForProof = false
/** Hosted only: a tenant without deliverable mail is not excused from the proof. */
export function requireMailForInviteAddressProof(): void {
  mailRequiredForProof = true
}
/** Test-only. */
export function resetInviteAddressProofPolicyForTests(): void {
  mailRequiredForProof = false
}
/** Whether a tenant without mail is excused (the self-host default). */
export function noMailExemptionApplies(): boolean {
  return !mailRequiredForProof
}

/**
 * Used by the landing page, code route and acceptance. `unavailable` means a proof is required but
 * cannot be mailed, so password sign-up is closed.
 */
export function inviteAddressProofMode(
  invite: { email: string | null; operatorIssued: boolean },
  mailDeliverable: boolean,
): 'none' | 'code' | 'unavailable' {
  if (!(invite.email ?? '').trim() || invite.operatorIssued) return 'none'
  if (mailDeliverable) return 'code'
  return mailRequiredForProof ? 'unavailable' : 'none'
}
/** Whether a code is involved. */
export function inviteNeedsAddressProof(invite: { email: string | null; operatorIssued: boolean }, mailDeliverable: boolean): boolean {
  return inviteAddressProofMode(invite, mailDeliverable) !== 'none'
}

/** Whether the failure budget is spent. */
export async function inviteAddressCodeLocked(valkey: IORedis, tenantId: string, tokenHash: string): Promise<boolean> {
  return Number(await valkey.get(failKey(tenantId, tokenHash))) >= INVITE_CODE_MAX_FAILURES
}

/**
 * Mint a code for the caller to mail, storing only its digest. Refused past the send budget or when
 * locked.
 */
export async function mintInviteAddressCode(
  valkey: IORedis,
  tenantId: string,
  tokenHash: string,
): Promise<{ ok: true; code: string } | { ok: false; reason: 'rate_limited' | 'locked' }> {
  if (await inviteAddressCodeLocked(valkey, tenantId, tokenHash)) return { ok: false, reason: 'locked' }
  if ((await bump(valkey, sendKey(tenantId, tokenHash), SEND_WINDOW_S)) > INVITE_CODE_MAX_SENDS) return { ok: false, reason: 'rate_limited' }
  const code = randomInt(0, 1_000_000).toString().padStart(6, '0')
  const d = digest(tokenHash, code)
  await valkey.multi()
    .set(codeKey(tenantId, tokenHash, d), '1', 'EX', INVITE_CODE_TTL_S)
    .lpush(liveKey(tenantId, tokenHash), d)
    .ltrim(liveKey(tenantId, tokenHash), 0, INVITE_CODE_LIVE - 1)
    .expire(liveKey(tenantId, tokenHash), INVITE_CODE_TTL_S)
    .exec()
  return { ok: true, code }
}

/**
 * Check a code. All wrong or stale codes are `invalid` and count against the budget, and a Valkey failure
 * fails closed. Does not spend the code, so a seat-limit refusal does not burn it.
 */
export async function checkInviteAddressCode(
  valkey: IORedis | undefined,
  tenantId: string,
  tokenHash: string,
  presented: string | null | undefined,
): Promise<'ok' | 'missing' | 'invalid' | 'locked'> {
  const code = (presented ?? '').replace(/\s+/g, '')
  if (!valkey) return code ? 'invalid' : 'missing'
  try {
    if (await inviteAddressCodeLocked(valkey, tenantId, tokenHash)) return 'locked'
    if (!code) return 'missing'
    const d = digest(tokenHash, code)
    const [live, exists] = await Promise.all([
      valkey.lrange(liveKey(tenantId, tokenHash), 0, INVITE_CODE_LIVE - 1),
      valkey.exists(codeKey(tenantId, tokenHash, d)),
    ])
    // Timing on the digest comparison is irrelevant given the attempt budget.
    if (exists === 1 && live.includes(d)) return 'ok'
    const fails = await bump(valkey, failKey(tenantId, tokenHash), FAILURE_WINDOW_S)
    return fails >= INVITE_CODE_MAX_FAILURES ? 'locked' : 'invalid'
  } catch (err) {
    console.error('[invite] address code store unreadable — refusing (fail closed)', err)
    return 'invalid'
  }
}

/** Spend every code after a successful acceptance. */
export async function spendInviteAddressCode(valkey: IORedis | undefined, tenantId: string, tokenHash: string): Promise<void> {
  if (!valkey) return
  try {
    const live = await valkey.lrange(liveKey(tenantId, tokenHash), 0, -1)
    await valkey.del(liveKey(tenantId, tokenHash), ...live.map((d) => codeKey(tenantId, tokenHash, d)))
  } catch { /* a stray code for a consumed link opens nothing */ }
}
