// Test sign-in: an admin runs a connection's real IdP round trip and sees what the sign-in would do,
// without creating a session, member, seat or group change.
//
// The test marker is never taken from the request. It is stored server-side, single-use and
// short-lived, with the tenant, admin sub and a hash of the admin's session id: in the OIDC `state`
// record, or keyed by the SAML AuthnRequest ID. Only the starting session can read the result.
import { createHash, randomBytes } from 'node:crypto'
import type IORedis from 'ioredis'
import type { OpenFgaClient } from '@openfga/sdk'
import { isTenantMember } from '@wikistead/authz'
import type { TenantDb } from '../db/index.js'
import { getEnrollConfig } from './enroll-domains.js'
import { enrollEligible } from './enroll-policy.js'
import { coerceGroups } from './oidc.js'
import { memberWithEmail } from './invites.js'
import { externalSubViolation } from './reserved-subs.js'
import { findMemberIdentityLink } from './member-identities.js'
import { loginMethodCeiling } from './login-methods.js'
import { samlEntitled } from './saml-entitlement.js'

/** How long a started test may take to come back, and how long its result stays readable. */
export const SIGN_IN_TEST_TTL_S = 600

/** The binding carried by a test marker: who started it, in which session. Never a token. */
export interface SignInTestBinding {
  adminSub: string
  /** sha256 of the admin's session id. The raw id is never stored. */
  sidHash: string
}

export const hashSessionId = (sid: string): string => createHash('sha256').update(sid).digest('hex')

/** What the sign-in would have done with the identity the IdP asserted. Display only. */
export type WouldMatch =
  | { kind: 'member'; displayName: string | null; email: string | null; deactivated: boolean }
  | { kind: 'auto_enrol' }
  | { kind: 'not_member' }
  | { kind: 'refused'; reason: 'reserved_subject' | 'email_required' | 'address_taken' }

/**
 * The claims a test shows. Deliberately a closed list of non-secret identity facts: no id_token, no
 * access token, no code, no assertion XML, no signature material.
 */
export interface SignInTestClaims {
  sub: string
  email: string | null
  /** null when the IdP did not say (SAML never does). */
  emailVerified: boolean | null
  name: string | null
  groups: string[]
  /** false: the connection does not trust groups, so a real sign-in would drop them. */
  groupsTrusted: boolean
  /** The member subject the sign-in would use after linking / namespacing. */
  memberSub: string
  match: WouldMatch
}

export interface SignInTestResult extends SignInTestBinding {
  tenantId: string
  connectionId: string
  kind: 'oidc' | 'saml'
  ok: boolean
  /** A short, admin-facing failure reason (the IdP's own error code/description, or the validator's). */
  error: string | null
  claims: SignInTestClaims | null
  at: string
}

const resultKey = (tenantId: string, id: string) => `signintest:result:${tenantId}:${id}`

// IdP / validator messages are shown to the administrator who configured the IdP. They are bounded and
// stripped of control characters, and they never carry tokens (openid-client and node-saml name the check
// that failed and leave out the material).
export function boundedReason(raw: unknown): string {
  const s = String(raw ?? '').replace(/[\u0000-\u001F\u007F]+/g, ' ').trim()
  return (s || 'unknown error').slice(0, 300)
}

export async function saveSignInTestResult(valkey: IORedis, result: SignInTestResult): Promise<string> {
  const id = randomBytes(18).toString('base64url')
  await valkey.set(resultKey(result.tenantId, id), JSON.stringify(result), 'EX', SIGN_IN_TEST_TTL_S)
  return id
}

/**
 * A result, only for the session that started the test. Anything else (another admin or browser,
 * another tenant, an expired or unknown id) returns null, which the route turns into a 404.
 */
export async function readSignInTestResult(
  valkey: IORedis, tenantId: string, id: string, caller: { sub: string; sid: string | undefined },
): Promise<SignInTestResult | null> {
  if (!id || id.length > 64 || !caller.sid) return null
  const raw = await valkey.get(resultKey(tenantId, id))
  if (!raw) return null
  let r: SignInTestResult
  try { r = JSON.parse(raw) as SignInTestResult } catch { return null }
  if (r.tenantId !== tenantId || r.adminSub !== caller.sub || r.sidHash !== hashSessionId(caller.sid)) return null
  return r
}

/** Stamp the connection's last successful test. RLS-scoped, so a missing row changes nothing. */
export async function recordSignInTestSuccess(db: TenantDb, kind: 'oidc' | 'saml', connectionId: string): Promise<void> {
  if (kind === 'oidc') await db.sql`UPDATE tenant_oidc SET last_test_succeeded_at = now() WHERE id = ${connectionId}`
  else await db.sql`UPDATE tenant_saml SET last_test_succeeded_at = now() WHERE id = ${connectionId}`
}

/**
 * The member subject an OIDC sign-in through this connection would use, in the callback's order
 * (routes/auth.ts): a stored link, then the namespace prefix, then the raw subject. Read-only.
 */
export async function oidcMemberSubFor(
  db: TenantDb, tenantId: string, conn: { id: string; subjectPrefix: string | null }, rawSub: string,
): Promise<{ sub: string; reserved: boolean }> {
  const linked = await findMemberIdentityLink(db, tenantId, conn.id, rawSub)
  if (linked) return { sub: linked, reserved: false }
  const reserved = !!externalSubViolation(rawSub)
  return { sub: conn.subjectPrefix ? conn.subjectPrefix + rawSub : rawSub, reserved }
}

/**
 * What a real sign-in would do with this identity, using the callback's checks without its writes.
 * The seat cap is not evaluated, since the answer would be stale by the time anyone acted on it.
 */
export async function describeWouldMatch(
  db: TenantDb, fga: OpenFgaClient, tenantId: string,
  input: { sub: string; reserved: boolean; email: string | null; emailVerified: boolean | null; groups: string[]; groupsTrusted: boolean },
): Promise<WouldMatch> {
  if (input.reserved) return { kind: 'refused', reason: 'reserved_subject' }
  if (await isTenantMember(fga, input.sub, tenantId)) {
    const [m] = await db.sql<{ display_name: string | null; display_name_override: string | null; email: string | null; deactivated_at: Date | null }[]>`
      SELECT display_name, display_name_override, email, deactivated_at FROM members WHERE tenant_id = ${tenantId} AND sub = ${input.sub}`
    return { kind: 'member', displayName: m?.display_name_override ?? m?.display_name ?? null, email: m?.email ?? null, deactivated: !!m?.deactivated_at }
  }
  const cfg = await getEnrollConfig(db)
  const eligible = enrollEligible({
    policy: cfg.policy,
    email: input.email,
    emailVerified: input.emailVerified,
    groups: coerceGroups(input.groupsTrusted ? input.groups : []),
    verifiedDomains: cfg.verifiedDomains,
    allowedGroups: cfg.allowedGroups,
  })
  if (!eligible) return { kind: 'not_member' }
  if (!input.email) return { kind: 'refused', reason: 'email_required' }
  if (await memberWithEmail(db.sql, tenantId, input.email)) return { kind: 'refused', reason: 'address_taken' }
  return { kind: 'auto_enrol' }
}

/**
 * Test history shown in the "Require SSO" confirmation, over enabled tenant OIDC connections and an
 * enabled, entitled SAML connection. Informational only.
 */
export async function ssoTestEvidence(
  db: TenantDb, tenant: { plan: string },
): Promise<{ connections: number; tested: number; lastTestSucceededAt: string | null }> {
  const ceiling = loginMethodCeiling()
  const stamps: (Date | null)[] = []
  if (ceiling.has('tenant-oidc')) {
    const rows = await db.sql<{ last_test_succeeded_at: Date | null }[]>`SELECT last_test_succeeded_at FROM tenant_oidc WHERE enabled`
    stamps.push(...rows.map((r) => r.last_test_succeeded_at))
  }
  if (ceiling.has('saml') && samlEntitled(tenant)) {
    const rows = await db.sql<{ last_test_succeeded_at: Date | null }[]>`SELECT last_test_succeeded_at FROM tenant_saml WHERE enabled`
    stamps.push(...rows.map((r) => r.last_test_succeeded_at))
  }
  const tested = stamps.filter((d): d is Date => d != null)
  const last = tested.length ? new Date(Math.max(...tested.map((d) => new Date(d).getTime()))).toISOString() : null
  return { connections: stamps.length, tested: tested.length, lastTestSucceededAt: last }
}
