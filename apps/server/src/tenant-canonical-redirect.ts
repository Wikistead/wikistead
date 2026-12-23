// Redirects browser navigation to a tenant's verified custom domain when the request arrived on another
// live host (usually its slug subdomain). Only `source: 'custom_domain'` from `tenantBaseUrl` is a
// redirect target, since template/compose addresses only describe the deployment.
//
// Only page loads a browser lands on move: the /pub/* shell, /auth/login, and the MCP OAuth
// authorize/complete pages (so the flow cookie stays on one host). API calls, the collab WebSocket,
// /mcp JSON-RPC, discovery documents and token POSTs answer on every host.
//
// 301 with `Cache-Control: max-age` set to the custom-domain recheck interval: the recheck can demote a
// domain automatically, and an unbounded 301 would keep sending browsers to the dead host.
import { DEFAULT_RECHECK_MS } from './routes/custom-domains.js'
import type { TenantAddress } from './email/base-url.js'

/**
 * The origin to redirect page navigation to, or null. Only a verified custom domain counts. Comparing
 * template/compose addresses with the request host would redirect on unrelated mismatches.
 */
export function canonicalOriginOf(address: TenantAddress): string | null {
  if (address.source !== 'custom_domain' || !address.url) return null
  try {
    return new URL(address.url).origin
  } catch {
    return null
  }
}

/**
 * The redirect target, or null when the tenant has no verified custom domain, the request is already on
 * it, or the method is not GET/HEAD.
 */
export function canonicalRedirectTarget(
  address: TenantAddress,
  requestHost: string,
  requestUrl: string,
  method: string,
): string | null {
  if (method !== 'GET' && method !== 'HEAD') return null
  const origin = canonicalOriginOf(address)
  if (!origin) return null
  let originHost: string
  try {
    originHost = new URL(origin).host
  } catch {
    return null
  }
  if (originHost.toLowerCase() === requestHost.toLowerCase()) return null
  return `${origin}${requestUrl}`
}

/** Fastify wiring: a minimal shape so this stays independent of the concrete Reply type. */
export interface RedirectableReply {
  code(statusCode: number): this
  header(name: string, value: string): this
  send(payload?: unknown): unknown
}

/** The redirect's cache lifetime in seconds: the custom-domain recheck interval. */
export const CANONICAL_REDIRECT_MAX_AGE_SECONDS = Math.floor(DEFAULT_RECHECK_MS / 1000)

/**
 * Sends the redirect (301 with a bounded `Cache-Control`) if `target` is non-null.
 * Returns whether it did, so the caller knows to stop handling the request
 * (`if (redirectToCanonicalHost(reply, target)) return`).
 */
export function redirectToCanonicalHost(reply: RedirectableReply, target: string | null): boolean {
  if (!target) return false
  reply.code(301).header('location', target).header('cache-control', `max-age=${CANONICAL_REDIRECT_MAX_AGE_SECONDS}`).send()
  return true
}
