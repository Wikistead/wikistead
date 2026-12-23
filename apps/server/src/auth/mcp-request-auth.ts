import type { FastifyRequest } from 'fastify'
import type IORedis from 'ioredis'
import { verifyMcpAccessToken } from '@wikistead/auth'
import { fgaClient, isTenantMember, setAuthzMcpClient } from '@wikistead/authz'
import { emit } from '@wikistead/events'
import { authenticateMcpApiKey } from '../api-key-auth.js'
import { isConnectionLive } from './mcp-oauth-refresh.js'
import { ACCOUNT_SUB_PREFIX } from './reserved-subs.js'
import { platformMayAssertAccountSub } from './platform-subject-namespace.js'

// Authenticate an /mcp request from its Bearer access token. The `mcp+jwt` must verify and must belong to
// the Host-resolved tenant. The token asserts identity only. Tool handlers re-check OpenFGA per operation
// and treat the token's scopes as a ceiling.

export interface McpPrincipal { sub: string; tenantId: string; scopes: string[]; groups: string[] }

/** FGA stores `user:<id>` in 512 bytes, and `user:` costs 5, so a complete subject may be 507. */
const MAX_MCP_SUB_LENGTH = 507

export async function authenticateMcpRequest(req: FastifyRequest, hostTenantId: string): Promise<McpPrincipal> {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')
  if (!m) throw Object.assign(new Error('missing bearer token'), { statusCode: 401 })
  let claims
  try {
    claims = await verifyMcpAccessToken({ secret: process.env.GUEST_TOKEN_SECRET! }, m[1]!)
  } catch {
    throw Object.assign(new Error('invalid or expired token'), { statusCode: 401 })
  }
  // A token minted for one tenant must not work at another.
  if (claims.tenantId !== hostTenantId) throw Object.assign(new Error('token tenant mismatch'), { statusCode: 401 })
  // /mcp bypasses the shared member hook, so membership is checked here per request. Otherwise a removed
  // member's token would keep working until it expired.
  //
  // The sub is not run through `externalSubViolation`: subs we minted carry reserved prefixes such as
  // `wc<conn8>_`. This relies on an mcp+jwt's sub always coming from a session (`mintMcpAccessToken` is
  // only called with the session user's sub). Only shape and the length FGA can store (507 bytes) are checked.
  if (claims.sub.length === 0 || /\s/.test(claims.sub) || Buffer.byteLength(claims.sub, 'utf8') > MAX_MCP_SUB_LENGTH) {
    throw Object.assign(new Error('invalid or expired token'), { statusCode: 401 })
  }
  // Deactivation and pending account deletion are checked explicitly, matching the API-key path,
  // without relying on the membership tuple having been retracted. An access token minted before a deletion
  // request outlives the revoked refresh token. Every failure returns the same 401.
  const [member] = await req.db.sql<{ deactivated_at: Date | null; deletion_requested_at: Date | null }[]>`
    SELECT deactivated_at, deletion_requested_at FROM members WHERE sub = ${claims.sub}`
  if (member?.deactivated_at || member?.deletion_requested_at) {
    throw Object.assign(new Error('invalid or expired token'), { statusCode: 401 })
  }
  if (!(await isTenantMember(fgaClient, claims.sub, hostTenantId))) {
    throw Object.assign(new Error('invalid or expired token'), { statusCode: 401 })
  }
  await assertMcpConnectionEnabled(req, claims.sub)
  // The app connection must still be live, so a disconnected app stops at its next call instead of at
  // token expiry. Tokens without connection claims (from older versions) are refused because no
  // disconnect could reach them. Clients recover with one refresh.
  if (!claims.clientId || !claims.familyId
    || !(await isConnectionLive(req.db, { tenantId: hostTenantId, sub: claims.sub, clientId: claims.clientId, familyId: claims.familyId }))) {
    throw Object.assign(new Error('invalid or expired token'), { statusCode: 401 })
  }
  setAuthzMcpClient(claims.clientId)
  return {
    sub: claims.sub, tenantId: claims.tenantId,
    scopes: Array.isArray(claims.scopes) ? claims.scopes : [],
    groups: Array.isArray(claims.groups) ? claims.groups : [],
  }
}

// Refuses members of an SSO connection that has MCP disabled, whichever credential they use. The
// connection is found by the subject prefix. Subs without one predate namespacing and are allowed.
// A `wacct_` subject is only valid when the deployment declares that platform namespace. Otherwise it
// is a stale row and is refused.
async function assertMcpConnectionEnabled(req: FastifyRequest, sub: string): Promise<void> {
  if (sub.startsWith(ACCOUNT_SUB_PREFIX) && !platformMayAssertAccountSub(sub)) {
    throw Object.assign(new Error('invalid or expired token'), { statusCode: 401 })
  }
  const prefix = /^wc[0-9a-f]{8}_/.exec(sub)?.[0]
  if (!prefix) return
  const [conn] = await req.db.sql<{ mcp_enabled: boolean }[]>`
    SELECT mcp_enabled FROM tenant_oidc WHERE subject_prefix = ${prefix} LIMIT 1`
  if (conn && !conn.mcp_enabled) throw Object.assign(new Error('invalid or expired token'), { statusCode: 401 })
}

// API-key variant of `authenticateMcpRequest`. `authenticateMcpApiKey` runs the same checks as the shared
// API-key hook and maps the key's scope onto MCP's per-tool scopes (/mcp is a single POST route, so the
// method-based ceiling cannot apply). The membership check is required: a key whose owner has no members
// row still verifies.
export async function authenticateMcpRequestByApiKey(req: FastifyRequest, hostTenantId: string, valkey: IORedis, token: string): Promise<McpPrincipal> {
  const result = await authenticateMcpApiKey(token, req, valkey)
  if (!result.ok) {
    if (result.failure.status === 429) {
      throw Object.assign(new Error('rate limited'), { statusCode: 429, retryAfterS: result.failure.retryAfterS })
    }
    throw Object.assign(new Error('invalid or expired token'), { statusCode: 401 })
  }
  if (!(await isTenantMember(fgaClient, result.sub, hostTenantId))) {
    emit({ type: 'auth.failed', tenantId: hostTenantId, method: 'membership', reason: 'not a member of this tenant' })
    throw Object.assign(new Error('invalid or expired token'), { statusCode: 401 })
  }
  await assertMcpConnectionEnabled(req, result.sub)
  return {
    sub: result.sub, tenantId: hostTenantId,
    // 'read' is read-only. Anything else, including a legacy NULL scope, gets both.
    scopes: result.scope === 'read' ? ['read'] : ['read', 'write'],
    // API keys carry no group claims.
    groups: [],
  }
}
