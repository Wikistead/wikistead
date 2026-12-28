// Self-service password reset. Requesting is unauthenticated, so it answers identically for any
// address and is rate limited. Completing may only update an existing credential (or create one from
// an admin setup link), so a reset never adds password sign-in to an SSO member. The token is minted
// when the mail is sent, which also starts its TTL.
import { createHash, randomBytes } from 'node:crypto'
import type { Sql } from 'postgres'
import type { TenantDb } from '../db/index.js'
import { hashPassword } from './password-hash.js'
import { validatePasswordPolicy } from './password-policy.js'
import { localLoginEnabled } from './login-methods.js'
import { auditIfEntitled } from '../audit/sink.js'
import { noticeSecurityChange, sendsNotice, type NoticeChoice } from '../email/security-notice.js'
import { PASSWORD_RESET_CLASS } from '../email/security-classes.js'
import { destroyMemberSessions } from './session.js'

// Short, since a reset link is a bearer credential.
export const RESET_TTL_MS = 60 * 60 * 1000

const hashToken = (plaintext: string) => createHash('sha256').update(plaintext).digest('hex')

// Returns null when no reset should be sent, and the caller responds the same either way.
export async function mintPasswordReset(db: TenantDb, tenant: { plan: string }, identifier: string): Promise<{ token: string; email: string; memberSub: string } | null> {
  if (!(await localLoginEnabled(db))) return null
  const id = identifier.trim().toLowerCase()
  if (!id) return null
  // Gate on the credential row and ignore the member's email: without a row it is not a password account.
  const [cred] = await db.sql<{ member_sub: string }[]>`
    SELECT member_sub FROM local_credentials WHERE identifier = ${id}`
  if (!cred) return null
  // Under the SSO requirement only exempt members get a link. The 204 response is unchanged.
  const { stanceBlocksLocalFor } = await import('./sso-stance.js')
  if (await stanceBlocksLocalFor(db, tenant, cred.member_sub)) return null
  const token = `pwr_${randomBytes(32).toString('base64url')}`
  await db.sql`
    INSERT INTO password_resets (tenant_id, member_sub, token_hash, expires_at)
    SELECT tenant_id, ${cred.member_sub}, ${hashToken(token)}, now() + ${`${RESET_TTL_MS} milliseconds`}::interval
    FROM local_credentials WHERE member_sub = ${cred.member_sub}`
  return { token, email: id, memberSub: cred.member_sub }
}

/**
 * Admin-initiated password link for an existing member, including SCIM or IdP members who have no
 * password yet. Members who already have one are allowed (`reissue`), for tenants without SMTP and
 * for SSO break-glass. Same single-use `pwr_` token as a reset.
 */
export async function mintPasswordSetup(
  db: TenantDb,
  memberSub: string,
): Promise<{ token: string; email: string; reissue: boolean } | null> {
  if (!(await localLoginEnabled(db))) return null
  const [member] = await db.sql<{ email: string | null }[]>`
    SELECT email FROM members WHERE sub = ${memberSub}`
  const email = (member?.email ?? '').trim().toLowerCase()
  if (!email) return null // no address is no sign-in name, and the route answers 400
  const [existing] = await db.sql`SELECT 1 FROM local_credentials WHERE member_sub = ${memberSub}`
  // The address must not be another member's sign-in name. Their own row is the reissue case.
  const [taken] = await db.sql`
    SELECT 1 FROM local_credentials WHERE identifier = ${email} AND member_sub <> ${memberSub}`
  if (taken) return null
  const token = `pwr_${randomBytes(32).toString('base64url')}`
  await db.sql`
    INSERT INTO password_resets (tenant_id, member_sub, token_hash, expires_at)
    SELECT tenant_id, ${memberSub}, ${hashToken(token)}, now() + ${`${RESET_TTL_MS} milliseconds`}::interval
    FROM members WHERE sub = ${memberSub}`
  return { token, email, reissue: Boolean(existing) }
}

// Every failure (unknown, expired or used token, password sign-in off) returns the same null.
export async function completePasswordReset(
  // Passed so the audit line is written in the same transaction as the password change.
  db: TenantDb, tenant: { id: string; plan: string }, token: string, newPassword: string,
  // Notify the member when a password is replaced (not when a setup link creates the first one).
  notice: NoticeChoice,
): Promise<{ memberSub: string } | null> {
  if (!(await localLoginEnabled(db))) return null
  if (!validatePasswordPolicy(newPassword)) {
    throw Object.assign(new Error('password does not meet the policy'), { statusCode: 400, code: 'weak_password' })
  }
  // Checked before the link is touched, so a refused password leaves the link usable.
  const { checkPasswordBlocklist } = await import('./password-blocklist.js')
  if ((await checkPasswordBlocklist(newPassword)) !== 'ok') {
    throw Object.assign(new Error('password appears in a blocklist'), { statusCode: 400, code: 'breached_password' })
  }
  // Hash outside the transaction so the KDF does not hold a database connection.
  const hash = await hashPassword(newPassword)
  return db.tx(async (tx: Sql) => {
    // Read the member first and check the SSO stance before consuming, so a refused link stays
    // usable once an exemption is granted.
    const [peek] = await tx<{ member_sub: string }[]>`
      SELECT member_sub FROM password_resets
       WHERE token_hash = ${hashToken(token)} AND used_at IS NULL AND expires_at > now()`
    if (!peek) return null
    const { stanceBlocksLocalFor } = await import('./sso-stance.js')
    if (await stanceBlocksLocalFor(db, tenant, peek.member_sub)) return null
    // One conditional UPDATE, so concurrent uses of a link cannot both win.
    const claimed = await tx<{ member_sub: string }[]>`
      UPDATE password_resets SET used_at = now()
       WHERE token_hash = ${hashToken(token)} AND used_at IS NULL AND expires_at > now()
      RETURNING member_sub`
    if (claimed.length === 0) return null
    const memberSub = claimed[0]!.member_sub
    // Update only: if the member was removed meanwhile, nothing is resurrected.
    const written = await tx<{ member_sub: string }[]>`
      UPDATE local_credentials SET password_hash = ${hash}, updated_at = now()
       WHERE member_sub = ${memberSub}
      RETURNING member_sub`
    if (written.length > 0 && sendsNotice(notice)) {
      await noticeSecurityChange(tx, { tenantId: tenant.id, memberSub, class: PASSWORD_RESET_CLASS, device: notice.device })
    }
    if (written.length === 0) {
      // A setup link may create the row, only for an existing member and a free address.
      const [member] = await tx<{ email: string | null }[]>`SELECT email FROM members WHERE sub = ${memberSub}`
      const email = (member?.email ?? '').trim().toLowerCase()
      if (!email) return null
      const [taken] = await tx`SELECT 1 FROM local_credentials WHERE identifier = ${email}`
      if (taken) return null
      await tx`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
               SELECT tenant_id, ${memberSub}, ${email}, ${hash} FROM members WHERE sub = ${memberSub}`
    }
    // Every session ends with the old password, including any an attacker holds.
    await destroyMemberSessions(tenant.id, memberSub, { within: tx })
    // Invalidate the member's other outstanding reset links.
    await tx`UPDATE password_resets SET used_at = now() WHERE member_sub = ${memberSub} AND used_at IS NULL`
    // The user is not signed in. The link proves control of this member.
    await auditIfEntitled(tx, tenant, {
      actor: `user:${memberSub}`, action: 'member.password_reset_completed', target: `member:${memberSub}`,
    })
    return { memberSub }
  })
}
