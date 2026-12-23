import type { TenantDb } from '../db/index.js'

// Request validation for `/mcp/oauth/authorize`, separate from IdP delegation and code issuance. Its main
// job is preventing open redirects: `redirect_uri` must exactly match a registered one or nothing is
// redirected.

export interface OAuthClient {
  clientId: string
  redirectUris: string[]
  // Untrusted free text from registration (length-capped only). Must be escaped wherever it is rendered.
  clientName: string | null
}

// Strips control and bidi-override characters so a client name cannot reorder the surrounding text.
// Null when nothing is left.
export function clientDisplayName(raw: string | null | undefined): string | null {
  return (raw ?? '').replace(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, ' ').replace(/ {2,}/g, ' ').trim() || null
}

// Null when unknown, in which case the caller must show an error and never redirect (RFC 6749 §4.1.2.1).
export async function resolveClient(db: TenantDb, clientId: string): Promise<OAuthClient | null> {
  if (!clientId) return null
  const rows = await db.sql<{ client_id: string; redirect_uris: string[]; client_name: string | null }[]>`
    SELECT client_id, redirect_uris, client_name FROM mcp_oauth_clients WHERE client_id = ${clientId} LIMIT 1`
  const row = rows[0]
  return row ? { clientId: row.client_id, redirectUris: row.redirect_uris, clientName: row.client_name ?? null } : null
}

export interface AuthorizeParams {
  clientId?: string
  redirectUri?: string
  responseType?: string
  codeChallenge?: string
  codeChallengeMethod?: string
  scope?: string
  state?: string
}

export interface ValidatedAuthorizeRequest {
  client: OAuthClient
  redirectUri: string
  codeChallenge: string
  scopes: string[]
  state?: string
}

// Shown to the user directly, never redirected: unknown client or unregistered redirect_uri (RFC 6749 §4.1.2.1).
export class AuthorizeDirectError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}
// Returned to the already-validated redirect_uri as `?error=...&state=...`.
export class AuthorizeRedirectError extends Error {
  constructor(readonly code: string, message: string, readonly redirectUri: string, readonly state?: string) { super(message) }
}

const ALLOWED_SCOPES = new Set(['read', 'write'])

// Client and redirect_uri problems throw AuthorizeDirectError, and everything after that throws
// AuthorizeRedirectError. PKCE is required and S256-only.
export function validateAuthorizeRequest(client: OAuthClient | null, params: AuthorizeParams): ValidatedAuthorizeRequest {
  if (!client) throw new AuthorizeDirectError('unauthorized_client', 'unknown client_id')
  const redirectUri = params.redirectUri ?? ''
  // Exact match only: no prefix, substring or trailing-slash normalization.
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    throw new AuthorizeDirectError('invalid_request', 'redirect_uri does not exactly match a registered redirect_uri')
  }
  const fail = (code: string, msg: string): never => { throw new AuthorizeRedirectError(code, msg, redirectUri, params.state) }
  if (params.responseType !== 'code') fail('unsupported_response_type', 'only response_type=code is supported')
  if (!params.codeChallenge) fail('invalid_request', 'code_challenge is required (PKCE)')
  if (params.codeChallengeMethod !== 'S256') fail('invalid_request', 'code_challenge_method must be S256')
  const scopes = (params.scope ?? 'read').trim().split(/\s+/).filter(Boolean)
  for (const s of scopes) if (!ALLOWED_SCOPES.has(s)) fail('invalid_scope', `unknown scope: ${s}`)
  return { client, redirectUri, codeChallenge: params.codeChallenge!, scopes: scopes.length ? scopes : ['read'], state: params.state }
}
