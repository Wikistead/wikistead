// One-time link mailed to the address on record, used to re-verify members who have no password, TOTP or
// passkey (federated-only). Spending it also requires the member's own session, so neither a stolen session
// nor a stolen mailbox is enough. Members with a stronger proof must use it instead, which is checked at mint
// and at spend. Tokens are 256-bit, stored hashed, short-lived, single-use, and bound to tenant, member and
// purpose. Minting a new link invalidates older ones.
import { createHash, randomBytes } from 'node:crypto'
import type { Sql } from 'postgres'
import type { TenantDb } from '../db/index.js'
import { hasConfirmedFactor } from './second-factors.js'

/** The acts behind this proof (migration 174's CHECK list). */
export type EmailProofPurpose = 'account_deletion' | 'data_export'

/** Minutes. Short because the link guards account deletion. */
export const EMAIL_PROOF_TTL_MIN = 30

const TOKEN_PREFIX = 'wep_'
const TOKEN_SHAPE = /^wep_[A-Za-z0-9_-]{40,60}$/

const hashToken = (plaintext: string) => createHash('sha256').update(plaintext).digest('hex')

/**
 * Whether the member has a password or a confirmed TOTP/passkey factor. Not host-specific: a passkey for
 * another host still counts.
 */
export async function holdsStrongerProof(db: TenantDb, sub: string): Promise<boolean> {
  const [pw] = await db.sql<[{ one: number }?]>`SELECT 1 AS one FROM local_credentials WHERE member_sub = ${sub}`
  return Boolean(pw) || (await hasConfirmedFactor(db, sub))
}

/** The address on record for the member, or null when there is none to mail. */
export async function addressOnRecord(sql: Sql, sub: string): Promise<string | null> {
  const [m] = await sql<[{ email: string | null }?]>`SELECT email FROM members WHERE sub = ${sub}`
  const email = (m?.email ?? '').trim()
  return email.includes('@') ? email : null
}

/**
 * Mint a link for (tenant, member, purpose). Spends the member's older live links of the same purpose first, in the
 * same transaction. Returns the plaintext exactly once.
 */
export async function mintEmailProof(db: TenantDb, tenantId: string, sub: string, purpose: EmailProofPurpose): Promise<string> {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
  await db.tx(async (tx) => {
    await tx`
      UPDATE member_email_proofs SET used_at = now()
       WHERE tenant_id = ${tenantId} AND member_sub = ${sub} AND purpose = ${purpose} AND used_at IS NULL AND expires_at > now()`
    await tx`
      INSERT INTO member_email_proofs (tenant_id, member_sub, purpose, token_hash, expires_at)
      VALUES (${tenantId}, ${sub}, ${purpose}, ${hashToken(token)}, now() + make_interval(mins => ${EMAIL_PROOF_TTL_MIN}))`
  })
  return token
}

/**
 * Whether `token` is a live link for this member, workspace and purpose. Read-only, so the route can check it
 * before its other guards without burning the link.
 */
export async function emailProofIsLive(sql: Sql, tenantId: string, sub: string, purpose: EmailProofPurpose, token: unknown): Promise<boolean> {
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) return false
  const [row] = await sql<[{ one: number }?]>`
    SELECT 1 AS one FROM member_email_proofs
     WHERE token_hash = ${hashToken(token)} AND tenant_id = ${tenantId} AND member_sub = ${sub} AND purpose = ${purpose}
       AND used_at IS NULL AND expires_at > now()`
  return Boolean(row)
}

/**
 * Spend the link in one UPDATE matching every binding, so concurrent uses cannot both succeed. True only when
 * this call spent it.
 */
export async function spendEmailProof(sql: Sql, tenantId: string, sub: string, purpose: EmailProofPurpose, token: unknown): Promise<boolean> {
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) return false
  const rows = await sql`
    UPDATE member_email_proofs SET used_at = now()
     WHERE token_hash = ${hashToken(token)} AND tenant_id = ${tenantId} AND member_sub = ${sub} AND purpose = ${purpose}
       AND used_at IS NULL AND expires_at > now()`
  return rows.count === 1
}
