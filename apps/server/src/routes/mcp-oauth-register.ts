import type { FastifyInstance } from 'fastify'
import { randomBytes } from 'node:crypto'
import type { TenantDb } from '../db/index.js'
import { bumpRateBucket, API_RATE_LIMIT_WINDOW_S } from '../rate-limit.js'
import { readIntEnv } from '../env-number.js'

// RFC 7591 Dynamic Client Registration for the MCP authorization server (remote MCP connectors require
// it). Registers public clients only (PKCE, no secret), bound to the Host's tenant. Unauthenticated per
// spec, so it is rate-limited by IP. redirect_uris are stored as the exact-match allowlist that
// authorize checks against.

const REGISTER_RL_MAX = readIntEnv('MCP_DCR_RL_MAX', process.env.MCP_DCR_RL_MAX, 20, { min: 0 }) // per IP per window

export interface RegisterRequest {
  redirect_uris?: unknown
  client_name?: unknown
  token_endpoint_auth_method?: unknown
}

function oauthBadRequest(error: string, description: string): Error & { statusCode: number; oauthError: string } {
  return Object.assign(new Error(description), { statusCode: 400, oauthError: error })
}

// Each entry must be an absolute https URI, or an http loopback for native clients (RFC 8252), with no
// fragment. Throws a 400 otherwise.
export function validateRedirectUris(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw oauthBadRequest('invalid_redirect_uri', 'redirect_uris must be a non-empty array')
  }
  const out: string[] = []
  for (const raw of input) {
    if (typeof raw !== 'string') throw oauthBadRequest('invalid_redirect_uri', 'each redirect_uri must be a string')
    let u: URL
    try { u = new URL(raw) } catch { throw oauthBadRequest('invalid_redirect_uri', `not an absolute URI: ${raw}`) }
    const isHttps = u.protocol === 'https:'
    const host = u.hostname
    const isLoopback = u.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]')
    if (!isHttps && !isLoopback) throw oauthBadRequest('invalid_redirect_uri', 'redirect_uri must be https or an http loopback (native client)')
    if (u.hash) throw oauthBadRequest('invalid_redirect_uri', 'redirect_uri must not contain a fragment')
    out.push(raw)
  }
  return out
}

export interface RegisteredClient {
  client_id: string
  redirect_uris: string[]
  client_name?: string
  token_endpoint_auth_method: 'none'
  grant_types: string[]
  response_types: string[]
  client_id_issued_at: number
}

// `now` is in milliseconds.
export async function registerClient(db: TenantDb, tenantId: string, body: RegisterRequest, now: number): Promise<RegisteredClient> {
  const redirectUris = validateRedirectUris(body.redirect_uris)
  const authMethod = body.token_endpoint_auth_method
  if (authMethod != null && authMethod !== 'none') {
    throw oauthBadRequest('invalid_client_metadata', 'only public clients (token_endpoint_auth_method=none) are supported')
  }
  const clientId = `mcp_${randomBytes(24).toString('base64url')}`
  const clientName = typeof body.client_name === 'string' && body.client_name.trim() !== '' ? body.client_name.slice(0, 200) : null
  await db.sql`
    INSERT INTO mcp_oauth_clients (tenant_id, client_id, redirect_uris, client_name, token_endpoint_auth_method)
    VALUES (${tenantId}, ${clientId}, ${redirectUris}, ${clientName}, 'none')`
  return {
    client_id: clientId,
    redirect_uris: redirectUris,
    ...(clientName ? { client_name: clientName } : {}),
    token_endpoint_auth_method: 'none',
    // Must match what the token endpoint accepts and the metadata advertises. Clients read this to
    // decide whether to use refresh tokens.
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    client_id_issued_at: Math.floor(now / 1000),
  }
}

export async function mcpOAuthRegisterPlugin(app: FastifyInstance) {
  app.post('/mcp/oauth/register', { config: { public: true } }, async (req, reply) => {
    const ok = await bumpRateBucket(app.valkey, `rl:mcpdcr:ip:${req.ip}`, REGISTER_RL_MAX, API_RATE_LIMIT_WINDOW_S)
    if (!ok) return reply.code(429).send({ error: 'too_many_requests' })
    try {
      const client = await registerClient(req.db, req.tenant.id, (req.body ?? {}) as RegisterRequest, Date.now())
      return reply.code(201).send(client)
    } catch (e) {
      const err = e as { statusCode?: number; oauthError?: string; message?: string }
      if (err.statusCode === 400) return reply.code(400).send({ error: err.oauthError ?? 'invalid_client_metadata', error_description: err.message })
      throw e
    }
  })
}
