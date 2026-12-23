// Second-factor storage. TOTP secrets are encrypted, since hashing is impossible: verification needs
// them back. A factor with null `confirmed_at` is not a factor: every "does this member have one"
// check reads confirmed rows only.
import type { TenantDb } from '../db/index.js'
import { encryptSecret, decryptSecret } from './secret-crypto.js'
import { noticeSecurityChange, sendsNotice, type NoticeChoice } from '../email/security-notice.js'
import { FACTOR_ADDED_CLASS, FACTOR_REMOVED_CLASS, FACTOR_REMOVED_BY_ADMIN_CLASS } from '../email/security-classes.js'

/**
 * The second-factor kinds, as a runtime value so the documentation ledger can enumerate them.
 * Recovery codes are not a kind (see RECOVERY_CAPABILITY_ID).
 */
export const SECOND_FACTOR_KINDS = ['totp', 'passkey'] as const
export type FactorKind = (typeof SECOND_FACTOR_KINDS)[number]

/** A factor as listed to its member. Carries no secret. */
export type MemberFactor = {
  id: string
  kind: FactorKind
  label: string
  createdAt: Date
  confirmedAt: Date | null
  lastUsedAt: Date | null
}

type FactorRow = {
  id: string
  kind: FactorKind
  label: string
  created_at: Date
  confirmed_at: Date | null
  last_used_at: Date | null
}

const toFactor = (r: FactorRow): MemberFactor => ({
  id: r.id,
  kind: r.kind,
  label: r.label,
  createdAt: r.created_at,
  confirmedAt: r.confirmed_at,
  lastUsedAt: r.last_used_at,
})

/** Begin a TOTP enrolment: an unconfirmed factor row and its encrypted secret, atomically. */
export async function startTotpEnrolment(
  db: TenantDb,
  args: { tenantId: string; memberSub: string; secret: string; label?: string },
): Promise<{ factorId: string }> {
  // Use `db.tx` instead of `sql.begin`: a namespace-promoted tenant needs its search_path set on the
  // transaction's connection.
  return db.tx(async (sql) => {
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO member_factors (tenant_id, member_sub, kind, label)
      VALUES (${args.tenantId}, ${args.memberSub}, 'totp', ${args.label ?? ''})
      RETURNING id`
    const factorId = row!.id
    await sql`
      INSERT INTO member_totp_secrets (factor_id, tenant_id, secret_enc)
      VALUES (${factorId}, ${args.tenantId}, ${encryptSecret(args.secret)})`
    return { factorId }
  })
}

/** Begin a passkey enrolment. There is no detail row until the authenticator has created the key. */
export async function startPasskeyEnrolment(
  db: TenantDb,
  args: { tenantId: string; memberSub: string; label?: string },
): Promise<{ factorId: string }> {
  const [row] = await db.sql<{ id: string }[]>`
    INSERT INTO member_factors (tenant_id, member_sub, kind, label)
    VALUES (${args.tenantId}, ${args.memberSub}, 'passkey', ${args.label ?? ''})
    RETURNING id`
  return { factorId: row!.id }
}

/** The decrypted secret, or null if the factor is gone. */
export async function totpSecretFor(db: TenantDb, factorId: string): Promise<string | null> {
  const [row] = await db.sql<{ secret_enc: string }[]>`
    SELECT secret_enc FROM member_totp_secrets WHERE factor_id = ${factorId}`
  return row ? decryptSecret(row.secret_enc) : null
}

/**
 * Confirm a pending enrolment. Returns false if there was none. The `confirmed_at IS NULL` condition keeps
 * the original timestamp.
 */
export async function confirmFactor(db: TenantDb, factorId: string, notice: NoticeChoice): Promise<boolean> {
  const rows = await db.sql<{ tenant_id: string; member_sub: string }[]>`
    UPDATE member_factors SET confirmed_at = now()
    WHERE id = ${factorId} AND confirmed_at IS NULL
    RETURNING tenant_id, member_sub`
  // Notify on every confirmation, including session-less enrolment, where someone with a stolen
  // password could plant their own factor.
  if (rows.length > 0 && sendsNotice(notice)) {
    await noticeSecurityChange(db.sql, { tenantId: rows[0]!.tenant_id, memberSub: rows[0]!.member_sub, class: FACTOR_ADDED_CLASS, device: notice.device })
  }
  return rows.length > 0
}

/**
 * All of the member's rows, confirmed or not, oldest first. Pending rows count against the cap, so
 * they must be visible and removable.
 */
export async function listFactors(db: TenantDb, memberSub: string): Promise<MemberFactor[]> {
  const rows = await db.sql<FactorRow[]>`
    SELECT id, kind, label, created_at, confirmed_at, last_used_at
    FROM member_factors
    WHERE member_sub = ${memberSub}
    ORDER BY created_at`
  return rows.map(toFactor)
}

/** Drop this member's unconfirmed rows. Called when a new enrolment starts. */
export async function discardPendingFactors(db: TenantDb, memberSub: string): Promise<number> {
  const rows = await db.sql`
    DELETE FROM member_factors WHERE member_sub = ${memberSub} AND confirmed_at IS NULL RETURNING id`
  return rows.length
}

/**
 * Whether the member holds any confirmed factor, of any kind, for any host.
 *
 * Do not use this to decide sign-in access. Use `presentableKinds`, which considers what the tenant
 * accepts at this host. Otherwise a member can be asked for a factor they cannot present.
 */
export async function hasConfirmedFactor(db: TenantDb, memberSub: string): Promise<boolean> {
  const [row] = await db.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM member_factors
    WHERE member_sub = ${memberSub} AND confirmed_at IS NOT NULL`
  return (row?.n ?? 0) > 0
}

/**
 * Spend a TOTP counter, refusing one already spent. Compare and write are one statement so two
 * requests with the same code cannot both succeed.
 */
export async function spendTotpCounter(db: TenantDb, factorId: string, counter: number): Promise<boolean> {
  const rows = await db.sql`
    UPDATE member_totp_secrets SET last_counter = ${counter}
    WHERE factor_id = ${factorId} AND (last_counter IS NULL OR last_counter < ${counter})
    RETURNING factor_id`
  return rows.length > 0
}

/** Record last use. Display data only. */
export async function markFactorUsed(db: TenantDb, factorId: string): Promise<void> {
  await db.sql`UPDATE member_factors SET last_used_at = now() WHERE id = ${factorId}`
}

/**
 * Remove one factor (the detail row cascades). Scoped by `member_sub` so a guessed id cannot remove
 * another member's factor.
 */
export async function deleteFactor(db: TenantDb, memberSub: string, factorId: string, notice: NoticeChoice): Promise<boolean> {
  const rows = await db.sql<{ tenant_id: string; confirmed_at: Date | null }[]>`
    DELETE FROM member_factors WHERE id = ${factorId} AND member_sub = ${memberSub} RETURNING tenant_id, confirmed_at`
  // Removing a pending enrolment sends no notice.
  if (rows.length > 0 && rows[0]!.confirmed_at && sendsNotice(notice)) {
    await noticeSecurityChange(db.sql, { tenantId: rows[0]!.tenant_id, memberSub, class: FACTOR_REMOVED_CLASS, device: notice.device })
  }
  return rows.length > 0
}

/** Remove every factor a member holds (member deletion, admin reset, self reset). */
export async function deleteAllFactors(db: TenantDb, memberSub: string, notice: NoticeChoice, by: 'admin' | 'self' = 'admin'): Promise<number> {
  const rows = await db.sql<{ tenant_id: string; confirmed_at: Date | null }[]>`
    DELETE FROM member_factors WHERE member_sub = ${memberSub} RETURNING tenant_id, confirmed_at`
  // An admin reset is reported without a device, since the browser was the administrator's.
  const confirmed = rows.filter((r) => r.confirmed_at)
  if (confirmed.length > 0 && sendsNotice(notice)) {
    await noticeSecurityChange(db.sql, by === 'self'
      ? { tenantId: confirmed[0]!.tenant_id, memberSub, class: FACTOR_REMOVED_CLASS, device: notice.device }
      : { tenantId: confirmed[0]!.tenant_id, memberSub, class: FACTOR_REMOVED_BY_ADMIN_CLASS })
  }
  return rows.length
}
