// Short-lived, consume-once Valkey stores for the MCP OAuth authorization-code flow: the validated
// authorize request across the login round-trip, and the one-time authorization code. Both are read with
// GETDEL so a replay fails. No tokens are stored here.
import type IORedis from 'ioredis'

const PENDING_TTL_S = 600 // authorize → post-login complete window
const CODE_TTL_S = 60 // code issuance → token exchange window (short, single-use)

const pendingKey = (id: string) => `mcpauthz:pending:${id}`
const codeKey = (code: string) => `mcpauthz:code:${code}`

// Stored at /mcp/oauth/authorize and consumed at /mcp/oauth/complete. redirect_uri is already validated
// against the registration, so /complete never re-derives it from request params.
export interface PendingAuthorize {
  clientId: string
  redirectUri: string
  codeChallenge: string
  scopes: string[]
  state?: string
  tenantId: string
  // Also set in an httpOnly cookie at /authorize and required to match at /complete, so the browser that
  // finishes the flow is the one that started it. Otherwise an attacker could start a flow with their own
  // client and lure a signed-in victim to /complete, receiving a code bound to the victim.
  flowNonce: string
  // RFC 9207 `iss`, captured at authorize time: with a custom domain the consent page may be on a
  // different host, and the client compares `iss` with the host it started at.
  iss: string
}

// Minted at /complete and consumed at /token, bound to everything the token exchange verifies.
export interface AuthCode {
  sub: string
  tenantId: string
  clientId: string
  redirectUri: string
  codeChallenge: string
  scopes: string[]
  groups: string[] // the member's groups at consent time (carried into the token for group-granted tool access)
}

export async function savePendingAuthorize(valkey: IORedis, id: string, data: PendingAuthorize): Promise<void> {
  await valkey.set(pendingKey(id), JSON.stringify(data), 'EX', PENDING_TTL_S)
}
export async function consumePendingAuthorize(valkey: IORedis, id: string): Promise<PendingAuthorize | null> {
  if (!id) return null
  const raw = await valkey.getdel(pendingKey(id))
  if (!raw) return null
  try { return JSON.parse(raw) as PendingAuthorize } catch { return null }
}
// Non-destructive read used to render the consent page. Only the approve/deny POST consumes the request,
// so a double approve finds nothing.
export async function peekPendingAuthorize(valkey: IORedis, id: string): Promise<PendingAuthorize | null> {
  if (!id) return null
  const raw = await valkey.get(pendingKey(id))
  if (!raw) return null
  try { return JSON.parse(raw) as PendingAuthorize } catch { return null }
}

export async function saveAuthCode(valkey: IORedis, code: string, data: AuthCode): Promise<void> {
  await valkey.set(codeKey(code), JSON.stringify(data), 'EX', CODE_TTL_S)
}
export async function consumeAuthCode(valkey: IORedis, code: string): Promise<AuthCode | null> {
  if (!code) return null
  const raw = await valkey.getdel(codeKey(code))
  if (!raw) return null
  try { return JSON.parse(raw) as AuthCode } catch { return null }
}

// Append query params to an already-validated redirect_uri, preserving existing params.
export function redirectWithParams(redirectUri: string, params: Record<string, string | undefined>): string {
  const u = new URL(redirectUri)
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v)
  return u.toString()
}
