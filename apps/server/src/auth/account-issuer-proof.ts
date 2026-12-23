// Trust decisions for sign-ins through the Wikistead account issuer, and the single-use
// re-authentication grant. Applies only when the login state was bound to the `platform` connection on a
// deployment that declares PLATFORM_OIDC_SUBJECT_NAMESPACE; never based on `iss`, subject shape or request
// parameters. A tenant's own IdP's `amr` is not interpreted.
import type IORedis from 'ioredis'
import { platformSubjectNamespace } from './platform-subject-namespace.js'

/** The step-up request the issuer understands (`acr_values`, OIDC Core §3.1.2.1). Mirrors the issuer's ACR_MFA. */
export const ACCOUNT_ACR_MFA = 'urn:wikistead:acr:mfa'

/**
 * Whether a callback's resolved connection is the declared Wikistead account issuer. `viaPlatform` must come
 * from the resolved connection's kind (auth.ts sets it there), never from anything the request carries.
 */
export const isDeclaredAccountIssuer = (viaPlatform: boolean, env: NodeJS.ProcessEnv = process.env): boolean =>
  viaPlatform && platformSubjectNamespace(env) !== null

// ── the re-authentication round trip ─────────────────────────────────────────────────────────────────────

/** OIDC Core §3.1.2.1 `max_age`, in seconds: the issuer must have authenticated the person this recently. */
export const REAUTH_MAX_AGE_S = 300
/** How far before the start an `auth_time` may sit and still count (clock skew between the two hosts). */
export const REAUTH_SKEW_S = 30
/** How long the grant waits for the protected request that asked for it. */
export const REAUTH_GRANT_TTL_S = 300

/** What the login state carries for a re-authentication round trip. Minted by the session-gated start only. */
export interface ReauthBinding {
  sub: string
  /** `hashSessionId` of the session that started it: the grant is usable from that session alone. */
  sidHash: string
  /** Seconds since the epoch, when the start was asked for. */
  startedAt: number
}

/**
 * openid-client already enforces `max_age` (OIDC Core §3.1.3.7 rule 11). This also requires the
 * authentication to have happened after the re-authentication was requested.
 */
export function reauthAuthTimeAcceptable(authTime: number | null, binding: ReauthBinding, nowS = Math.floor(Date.now() / 1000)): boolean {
  if (authTime === null || !Number.isFinite(authTime)) return false
  if (authTime < binding.startedAt - REAUTH_SKEW_S) return false
  return authTime <= nowS + REAUTH_SKEW_S
}

const grantKey = (tenantId: string, sub: string, sidHash: string) => `reauth:issuer:${tenantId}:${sub}:${sidHash}`

export async function writeReauthGrant(valkey: IORedis, tenantId: string, binding: ReauthBinding): Promise<void> {
  await valkey.set(grantKey(tenantId, binding.sub, binding.sidHash), '1', 'EX', REAUTH_GRANT_TTL_S)
}

/** Take the grant (GETDEL): single-use, and found only under the same tenant, member and session. */
export async function takeReauthGrant(valkey: IORedis, tenantId: string, sub: string, sidHash: string): Promise<boolean> {
  return (await valkey.getdel(grantKey(tenantId, sub, sidHash))) === '1'
}
