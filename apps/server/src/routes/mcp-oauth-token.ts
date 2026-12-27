import type { FastifyInstance } from 'fastify'
import { createHash } from 'node:crypto'
import { mintMcpAccessToken } from '@wikistead/auth'
import { consumeAuthCode } from '../auth/mcp-oauth-store.js'
import { mintRefreshFamily, redeemAndRotate } from '../auth/mcp-oauth-refresh.js'
import { bumpRateBucket, API_RATE_LIMIT_WINDOW_S } from '../rate-limit.js'
import { readIntEnv } from '../env-number.js'

const TOKEN_RL_MAX = readIntEnv('MCP_TOKEN_RL_MAX', process.env.MCP_TOKEN_RL_MAX, 60, { min: 0 }) // per IP per window

// OAuth 2.1 token endpoint. Exchanges a single-use authorization code and PKCE verifier for a
// tenant-bound access token, checking every binding the code carries (tenant, client_id, redirect_uri,
// PKCE). Also handles rotating refresh tokens, and every code exchange issues one.

// Out-of-range or non-numeric values fall back to the default with a warning. Clamping would pick
// a value the operator did not ask for.
export function ttlFromEnv(name: string, raw: string | undefined, def: number, min: number, max: number): number {
  const n = Number(raw?.trim() || def)
  if (!Number.isFinite(n) || n < min || n > max) {
    console.warn(`[mcp-oauth-token] ${name}=${raw} is out of range [${min}, ${max}]s — using the default ${def}s instead`)
    return def
  }
  return n
}
// Capped at a day: refresh tokens keep clients connected, so a longer access-token TTL only widens the
// window for a leaked token.
const MCP_TOKEN_TTL_S = ttlFromEnv('MCP_TOKEN_TTL_S', process.env.MCP_TOKEN_TTL_S, 3600, 60, 86_400) // 1min-24h
// Sliding: each rotation extends it, so this bounds idle time and leaves total lifetime open. A chain ends on reuse
// detection, client mismatch, or member removal or suspension.
const MCP_REFRESH_TOKEN_TTL_S = ttlFromEnv('MCP_REFRESH_TOKEN_TTL_S', process.env.MCP_REFRESH_TOKEN_TTL_S, 2_592_000, 3_600, 31_536_000) // 1h-365d

// RFC 7636 S256. The challenge is not secret, so a plain comparison is fine.
export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (!codeVerifier || !codeChallenge) return false
  return createHash('sha256').update(codeVerifier).digest('base64url') === codeChallenge
}

interface TokenBody {
  grant_type?: string; code?: string; code_verifier?: string; client_id?: string; redirect_uri?: string
  refresh_token?: string
}

export async function mcpOAuthTokenPlugin(app: FastifyInstance) {
  // Public clients authenticate via PKCE only. Unknown hosts get a 404.
  app.post<{ Body: TokenBody }>('/mcp/oauth/token', { config: { public: true } }, async (req, reply) => {
    reply.header('cache-control', 'no-store')
    // IP rate limit against resource exhaustion. Runs before grant-type dispatch so it covers both grants.
    if (!(await bumpRateBucket(app.valkey, `rl:mcptoken:ip:${req.ip}`, TOKEN_RL_MAX, API_RATE_LIMIT_WINDOW_S))) {
      return reply.code(429).send({ error: 'too_many_requests' })
    }
    const b = (req.body ?? {}) as TokenBody
    const fail = (error: string) => reply.code(400).send({ error })

    if (b.grant_type === 'refresh_token') {
      // Reject missing fields here: redeemAndRotate treats a client_id mismatch as reuse and revokes the
      // family, which a malformed request should not trigger.
      if (!b.refresh_token || !b.client_id) return fail('invalid_request')
      const result = await redeemAndRotate(req.db, req.tenant.id, b.refresh_token, b.client_id, MCP_REFRESH_TOKEN_TTL_S)
      if (!result.ok) return fail(result.reason)
      const access_token = await mintMcpAccessToken(
        { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: MCP_TOKEN_TTL_S },
        { tenantId: req.tenant.id, sub: result.binding.sub, scopes: result.binding.scopes, groups: result.binding.groups, clientId: result.binding.clientId, familyId: result.familyId },
      )
      return {
        access_token, refresh_token: result.refreshToken, token_type: 'Bearer',
        expires_in: MCP_TOKEN_TTL_S, scope: result.binding.scopes.join(' '),
      }
    }

    if (b.grant_type !== 'authorization_code') return fail('unsupported_grant_type')
    const authCode = await consumeAuthCode(app.valkey, b.code ?? '') // GETDEL, so single-use
    if (!authCode) return fail('invalid_grant')
    // Every binding on the code must match.
    if (authCode.tenantId !== req.tenant.id) return fail('invalid_grant')
    if (authCode.clientId !== b.client_id) return fail('invalid_grant')
    if (authCode.redirectUri !== b.redirect_uri) return fail('invalid_grant')
    if (!verifyPkceS256(b.code_verifier ?? '', authCode.codeChallenge)) return fail('invalid_grant')

    // Always issued, since there is no `offline_access` scope.
    const { refreshToken: refresh_token, familyId } = await mintRefreshFamily(req.db, authCode.tenantId, MCP_REFRESH_TOKEN_TTL_S, {
      sub: authCode.sub, clientId: authCode.clientId, scopes: authCode.scopes, groups: authCode.groups ?? [],
    })
    // Minted after the family, because the access token names it.
    const access_token = await mintMcpAccessToken(
      { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: MCP_TOKEN_TTL_S },
      { tenantId: authCode.tenantId, sub: authCode.sub, scopes: authCode.scopes, groups: authCode.groups ?? [], clientId: authCode.clientId, familyId },
    )
    return {
      access_token, refresh_token, token_type: 'Bearer',
      expires_in: MCP_TOKEN_TTL_S, scope: authCode.scopes.join(' '),
    }
  })
}
