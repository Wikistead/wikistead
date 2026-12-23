import type { FastifyReply, FastifyRequest } from 'fastify'
import { isHttpsRequest } from './auth/request-protocol.js'

// Security headers for every response. Set here because ingress-nginx 1.12+ refuses
// `configuration-snippet` by default. The web image sets the same ones (apps/web/security-headers.conf).
//
// - nosniff: always.
// - Referrer-Policy: a default only. A route with a stricter one keeps it (account pages send
//   `no-referrer` because reset and verification tokens ride their URL).
// - HSTS: only over HTTPS, since HSTS on a plaintext host locks browsers out.
// - `frame-ancestors 'self'`: a separate CSP header, never merged into a route's own. Browsers
//   intersect CSP headers, so this can only narrow what a route sends.
export const FRAME_ANCESTORS_FLOOR = "frame-ancestors 'self'"
export const DEFAULT_REFERRER_POLICY = 'strict-origin-when-cross-origin'
export const HSTS_VALUE = 'max-age=31536000; includeSubDomains'

/**
 * May this response skip the `frame-ancestors 'self'` floor? Only a route that opted
 * in (`config.ownFrameAncestors`) and whose own policy names `frame-ancestors` with explicit sources
 * (never `*` or a bare scheme). The extension frame shell is the one such route: it is served on the
 * user-content origin and must be embeddable by the workspace's app origin, which 'self' would refuse.
 */
export function ownsFrameAncestors(optedIn: boolean, csp: unknown): boolean {
  if (!optedIn || csp === undefined) return false
  const values = (Array.isArray(csp) ? csp : [csp]).map(String)
  const directive = values.flatMap((v) => v.split(';')).map((d) => d.trim()).find((d) => d.startsWith('frame-ancestors '))
  if (!directive) return false
  const sources = directive.slice('frame-ancestors '.length).trim().split(/\s+/)
  return sources.length > 0 && sources.every((s) => s !== '*' && !/^[a-z][a-z0-9+.-]*:$/i.test(s) && !s.includes('*'))
}

export function applySecurityHeaders(req: Pick<FastifyRequest, 'headers' | 'protocol'> & { routeOptions?: { config?: { ownFrameAncestors?: boolean } } }, reply: FastifyReply): void {
  reply.header('X-Content-Type-Options', 'nosniff')
  if (!reply.getHeader('referrer-policy')) reply.header('Referrer-Policy', DEFAULT_REFERRER_POLICY)
  if (isHttpsRequest(req)) reply.header('Strict-Transport-Security', HSTS_VALUE)
  const csp = reply.getHeader('content-security-policy')
  if (ownsFrameAncestors(req.routeOptions?.config?.ownFrameAncestors === true, csp)) return
  if (csp === undefined) {
    reply.header('Content-Security-Policy', FRAME_ANCESTORS_FLOOR)
  } else {
    const values = (Array.isArray(csp) ? csp : [csp]).map(String)
    if (!values.includes(FRAME_ANCESTORS_FLOOR)) reply.header('Content-Security-Policy', [...values, FRAME_ANCESTORS_FLOOR])
  }
}
