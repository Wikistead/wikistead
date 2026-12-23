// Thin wrapper over openid-client v6, which handles discovery, PKCE, state/nonce, code exchange and
// id_token validation.
import * as oidc from 'openid-client'
import { guardedFetch } from '../safe-fetch.js'
import { readBoolEnv } from '../env-bool.js'

// clientSecret is decrypted by the loader. Null means a public (PKCE) client.
export interface TenantOidcConfig {
  issuer: string
  clientId: string
  clientSecret: string | null
  scopes: string
  redirectUri: string
  // The id_token claim holding the user's groups (default 'groups').
  groupsClaim?: string
}

// The groups claim is untrusted: keep non-empty strings, trimmed, de-duplicated and bounded. Excess
// is truncated and logged without throwing, so an IdP anomaly cannot block login.
const MAX_GROUPS = 100
const MAX_GROUP_LEN = 200
export function coerceGroups(raw: unknown, sub?: string): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  let dropped = false
  for (const v of raw) {
    if (typeof v !== 'string') { dropped = true; continue }
    const name = v.trim()
    if (!name) { dropped = true; continue }
    const bounded = name.length > MAX_GROUP_LEN ? name.slice(0, MAX_GROUP_LEN) : name
    if (bounded.length < name.length) dropped = true
    if (!seen.has(bounded)) seen.add(bounded)
    if (seen.size >= MAX_GROUPS) { dropped = dropped || seen.size < raw.length; break }
  }
  if (dropped || seen.size < raw.length) {
    console.warn(`[oidc:groups] coerced groups claim for ${sub ?? 'user'}: ${raw.length} in → ${seen.size} kept (truncated/filtered)`)
  }
  return [...seen]
}

// The platform IdP from env, used by tenants without their own. Unset by default.
export function loadPlatformOidc(): TenantOidcConfig | null {
  const issuer = process.env.PLATFORM_OIDC_ISSUER
  if (!issuer) return null
  return {
    issuer,
    clientId: process.env.PLATFORM_OIDC_CLIENT_ID!,
    clientSecret: process.env.PLATFORM_OIDC_CLIENT_SECRET ?? null,
    scopes: process.env.PLATFORM_OIDC_SCOPES ?? 'openid email profile',
    redirectUri: process.env.PLATFORM_OIDC_REDIRECT_URI!,
    groupsClaim: process.env.PLATFORM_OIDC_GROUPS_CLAIM, // default 'groups' if unset
  }
}

// Cosmetic display name for the platform connection. Unset or blank is null.
export function platformOidcLabel(): string | null {
  const raw = process.env.PLATFORM_OIDC_LABEL
  if (!raw) return null
  const trimmed = raw.trim()
  return trimmed || null
}

// The platform connection's "trust email" opt-in, off by default: otherwise an invite is accepted only
// with `email_verified: true`. Set it only if the IdP releases verified addresses alone.
export function platformOidcTrustsEmail(): boolean {
  return readBoolEnv('PLATFORM_OIDC_TRUST_EMAIL', process.env.PLATFORM_OIDC_TRUST_EMAIL)
}

// SSRF hardening: discovery, JWKS and token requests all go through `guardedFetch`, since a public
// discovery document could point `jwks_uri` or `token_endpoint` at an internal address. It requires
// https and public IPs (unless OIDC_ALLOW_PRIVATE_ISSUER is set) and connects to the checked IP.
//
// http:// issuers can only come from the operator's env config or tests (tenant issuers must be
// https), so that path uses the default fetch.
async function discover(cfg: TenantOidcConfig): Promise<oidc.Configuration> {
  if (cfg.issuer.startsWith('http://')) {
    return oidc.discovery(new URL(cfg.issuer), cfg.clientId, cfg.clientSecret ?? undefined, undefined, { execute: [oidc.allowInsecureRequests] })
  }
  const allowPrivate = readBoolEnv('OIDC_ALLOW_PRIVATE_ISSUER', process.env.OIDC_ALLOW_PRIVATE_ISSUER)
  return oidc.discovery(new URL(cfg.issuer), cfg.clientId, cfg.clientSecret ?? undefined, undefined, {
    [oidc.customFetch]: guardedFetch({ allowPrivate }) as unknown as oidc.CustomFetch,
  })
}

export interface LoginRedirect {
  url: string
  state: string
  nonce: string
  codeVerifier: string
}

// Build the authorization URL with fresh state, nonce and PKCE verifier. The redirect_uri varies by
// tenant subdomain and flow, so the caller derives it from the request and registers it with the IdP.
// The caller must store the state for one-time use before redirecting.
export async function buildLogin(cfg: TenantOidcConfig, redirectUri: string, extraParams?: Record<string, string>): Promise<LoginRedirect> {
  const config = await discover(cfg)
  const codeVerifier = oidc.randomPKCECodeVerifier()
  const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier)
  const state = oidc.randomState()
  const nonce = oidc.randomNonce()
  const url = oidc.buildAuthorizationUrl(config, {
    // Extra parameters go first so they cannot override the security parameters.
    ...(extraParams ?? {}),
    redirect_uri: redirectUri,
    scope: cfg.scopes,
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  }).href
  return { url, state, nonce, codeVerifier }
}

// Only boolean true or "true" counts as verified. Missing or unrecognised values are null, which
// domain auto-enrolment treats as not verified.
export function coerceEmailVerified(raw: unknown): boolean | null {
  if (raw === true || raw === 'true') return true
  if (raw === false || raw === 'false') return false
  return null
}

export interface IdpClaims {
  sub: string
  email: string | null
  // Domain auto-enrolment depends on this (see coerceEmailVerified).
  emailVerified: boolean | null
  name: string | null
  // Profile image URL. Visible to other members, unlike email.
  picture: string | null
  // Bounded groups from the configured claim, synced for existing members only. [] if omitted.
  groups: string[]
}

// Exchange the callback code and return the verified id_token claims. Throws if state, nonce, PKCE
// or signature checks fail.
export async function exchangeCode(
  cfg: TenantOidcConfig,
  currentUrl: string,
  expect: { state: string; nonce: string; codeVerifier: string },
): Promise<IdpClaims> {
  return (await exchangeCodeWithAuthentication(cfg, currentUrl, expect)).claims
}

/**
 * How the IdP says the user authenticated: `amr` (RFC 8176) and `auth_time` (OIDC Core §2). Kept out
 * of `IdpClaims` because only the Wikistead account issuer's values are meaningful.
 */
export interface IdpAuthentication {
  /** At most 16 strings of at most 32 chars; [] when absent or malformed. */
  amr: string[]
  /** Seconds since the epoch, or null. */
  authTime: number | null
}

export const coerceAmr = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 32).slice(0, 16) : []

export async function exchangeCodeWithAuthentication(
  cfg: TenantOidcConfig,
  currentUrl: string,
  expect: { state: string; nonce: string; codeVerifier: string; /** OIDC Core §3.1.2.1: openid-client then requires `auth_time` within it. */ maxAge?: number },
): Promise<{ claims: IdpClaims; authentication: IdpAuthentication }> {
  const config = await discover(cfg)
  const tokens = await oidc.authorizationCodeGrant(config, new URL(currentUrl), {
    expectedState: expect.state,
    expectedNonce: expect.nonce,
    pkceCodeVerifier: expect.codeVerifier,
    ...(expect.maxAge !== undefined ? { maxAge: expect.maxAge } : {}),
  })
  const claims = tokens.claims()
  if (!claims?.sub) throw new Error('id_token has no sub')
  const sub = String(claims.sub)
  const raw = claims as Record<string, unknown>
  return {
    claims: {
      sub,
      email: typeof claims.email === 'string' ? claims.email : null,
      emailVerified: coerceEmailVerified(raw.email_verified),
      name: typeof claims.name === 'string' ? claims.name : null,
      picture: typeof claims.picture === 'string' ? claims.picture : null,
      // Read the configured groups claim (default 'groups').
      groups: coerceGroups(raw[cfg.groupsClaim || 'groups'], sub),
    },
    authentication: {
      amr: coerceAmr(raw.amr),
      authTime: typeof raw.auth_time === 'number' && Number.isFinite(raw.auth_time) ? raw.auth_time : null,
    },
  }
}
