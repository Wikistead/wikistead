// Second-factor recovery codes: how a member gets back into their own account after losing their
// authenticator. A code substitutes for the second factor for one sign-in. Only that code is burned,
// and a replacement is issued in the same transaction (NIST SP 800-63B-4 §4.2.1.1). Factors, other
// codes and sessions are untouched. Availability does not depend on member count or role.
import { randomBytes, createHash } from 'node:crypto'
import type { TenantDb } from '../db/index.js'

/** Codes per set. */
export const RECOVERY_CODE_COUNT = 10

/** The recovery path's name in the documentation ledger. It is not a factor kind. */
export const RECOVERY_CAPABILITY_ID = 'recovery-code'
/** 80 bits, so offline guessing is infeasible without a KDF. */
export const CODE_BYTES = 10
// Crockford base32 (no I, L, O or U), since codes are read off a screen and typed by hand.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/**
 * Deployment switch, on by default so self-hosters are not one lost phone from lockout. Read it only
 * through this function.
 */
export function recoveryEnabled(): boolean {
  return (process.env.SECOND_FACTOR_RECOVERY ?? 'on').toLowerCase() !== 'off'
}

/** Strip case, spaces and grouping dashes from typed input. */
export function normalizeCode(input: string): string {
  return input.toUpperCase().replace(/[^0-9A-Z]/g, '')
}

export function hashCode(normalized: string): Buffer {
  return createHash('sha256').update(normalized).digest()
}

/** `xxxx-xxxx-xxxx-xxxx` */
export function formatCode(raw: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of raw) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31]
  return (out.slice(0, 16).match(/.{1,4}/g) ?? []).join('-')
}

/** Whether this member may use recovery codes. Depends only on the switch and the member's own rows. */
export async function recoveryCodesUsable(db: TenantDb, memberSub: string): Promise<boolean> {
  if (!recoveryEnabled()) return false
  const [row] = await db.sql<[{ live: string }]>`
    SELECT count(*)::text AS live FROM member_recovery_codes
    WHERE member_sub = ${memberSub} AND used_at IS NULL AND revoked_at IS NULL`
  return Number(row?.live ?? 0) > 0
}

export interface RecoverySetStatus {
  /** Codes still usable. Zero means no live set. */
  remaining: number
  mintedAt: Date | null
}

/** Remaining count and mint time, never a code. */
export async function recoverySetStatus(db: TenantDb, memberSub: string): Promise<RecoverySetStatus> {
  const [row] = await db.sql<[{ remaining: string; minted: Date | null }]>`
    SELECT count(*) FILTER (WHERE used_at IS NULL AND revoked_at IS NULL)::text AS remaining,
           max(created_at) FILTER (WHERE used_at IS NULL AND revoked_at IS NULL) AS minted
    FROM member_recovery_codes WHERE member_sub = ${memberSub}`
  return { remaining: Number(row?.remaining ?? 0), mintedAt: row?.minted ?? null }
}

/**
 * Mint a new set, revoking the old one so a leaked printout stops working. The returned plaintext is
 * shown once and not stored.
 */
export async function mintRecoveryCodes(
  db: TenantDb,
  args: { tenantId: string; memberSub: string },
): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode)
  await db.tx(async (sql) => {
    await sql`
      UPDATE member_recovery_codes SET revoked_at = now()
      WHERE member_sub = ${args.memberSub} AND used_at IS NULL AND revoked_at IS NULL`
    for (const code of codes) {
      await sql`
        INSERT INTO member_recovery_codes (tenant_id, member_sub, code_hash)
        VALUES (${args.tenantId}, ${args.memberSub}, ${hashCode(normalizeCode(code))})`
    }
  })
  return codes
}

/**
 * Revoke the member's live codes, keeping history. Call wherever factors are cleared, or an old
 * printout would still bypass a newly enrolled factor. Returns how many were live.
 */
export async function revokeRecoveryCodes(db: TenantDb, memberSub: string): Promise<number> {
  const rows = await db.sql<{ id: string }[]>`
    UPDATE member_recovery_codes SET revoked_at = now()
    WHERE member_sub = ${memberSub} AND used_at IS NULL AND revoked_at IS NULL
    RETURNING id`
  return rows.length
}

export type RecoveryOutcome =
  /** `replacement` is the newly issued code's plaintext, available only here. `remaining` includes it. */
  | { ok: true; memberSub: string; remaining: number; replacement: string }
  | { ok: false }

/** One fresh code. */
export function newRecoveryCode(): string {
  return formatCode(randomBytes(CODE_BYTES))
}

/**
 * At or below this many live codes, prompt the member to mint a new set. Each use issues a
 * replacement, so only older, partly spent sets get here.
 */
export const RECOVERY_LOW_THRESHOLD = 3

/**
 * Spend a code and issue its replacement.
 *
 * Every failure (wrong code, no set, revoked, switched off) does the same hash and lookup and returns
 * the same result, so callers learn nothing about the account. The conditional UPDATE means two
 * racing attempts cannot both win.
 */
export async function spendRecoveryCode(
  db: TenantDb,
  args: {
    memberSub?: string
    code: string
    /**
     * Runs inside the transaction, only when a code was spent, so the audit entry and the spend commit
     * or roll back together.
     */
    inTx?: (sql: TenantDb['sql'], spent: { remaining: number }) => Promise<void>
  },
): Promise<RecoveryOutcome> {
  const enabled = recoveryEnabled()
  const normalized = normalizeCode(args.code ?? '')
  const digest = hashCode(normalized)
  return db.tx(async (sql) => {
    // Scoped to the factor session's member, so one member's code cannot open another account.
    const rows = await sql<{ id: string; member_sub: string; tenant_id: string }[]>`
      UPDATE member_recovery_codes SET used_at = now()
      WHERE code_hash = ${digest}
        AND used_at IS NULL AND revoked_at IS NULL
        AND (${args.memberSub ?? null}::text IS NULL OR member_sub = ${args.memberSub ?? null})
      RETURNING id, member_sub, tenant_id`
    if (!enabled || rows.length === 0 || normalized.length === 0) {
      // Undo the spend when the switch is off, so refused attempts do not consume codes.
      if (!enabled && rows.length > 0) await sql`UPDATE member_recovery_codes SET used_at = NULL WHERE id = ${rows[0]!.id}`
      return { ok: false }
    }
    const memberSub = rows[0]!.member_sub
    // Only the winner of the UPDATE gets here, so one use issues exactly one replacement.
    const replacement = newRecoveryCode()
    await sql`
      INSERT INTO member_recovery_codes (tenant_id, member_sub, code_hash)
      VALUES (${rows[0]!.tenant_id}, ${memberSub}, ${hashCode(normalizeCode(replacement))})`
    const [left] = await sql<[{ n: string }]>`
      SELECT count(*)::text AS n FROM member_recovery_codes
      WHERE member_sub = ${memberSub} AND used_at IS NULL AND revoked_at IS NULL`
    const remaining = Number(left?.n ?? 0)
    await args.inTx?.(sql as unknown as TenantDb['sql'], { remaining })
    return { ok: true, memberSub, remaining, replacement }
  })
}
