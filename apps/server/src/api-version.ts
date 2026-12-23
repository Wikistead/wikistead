// The public API is served under `/api/v1`. The edge strips `/api`, and `rewriteUrl` removes `/v1`
// before routing, so routes, hooks and exemptions match bare paths. The API-key check in app.ts asks
// `isApiV1()` which spelling the caller used.
import type { IncomingMessage } from 'node:http'
import type { FastifyReply } from 'fastify'

const V1_FLAG = Symbol.for('api.v1')
const V1_PREFIX = '/v1'

/** Fastify `rewriteUrl`: `/v1/x?q` becomes `/x?q` and `/v1` becomes `/`. Anything else is untouched. */
export function rewriteApiVersion(req: IncomingMessage): string {
  const url = req.url ?? '/'
  if (url === V1_PREFIX || url.startsWith(`${V1_PREFIX}/`) || url.startsWith(`${V1_PREFIX}?`)) {
    ;(req as unknown as Record<symbol, boolean>)[V1_FLAG] = true
    const rest = url.slice(V1_PREFIX.length)
    return rest === '' || rest.startsWith('?') ? `/${rest}` : rest
  }
  return url
}

/** Did this request arrive under the `/v1` prefix? */
export function isApiV1(req: { raw: IncomingMessage }): boolean {
  return (req.raw as unknown as Record<symbol, boolean>)[V1_FLAG] === true
}

/**
 * Paths that accept an API key without the `/v1` prefix. `/mcp` is versioned by the MCP protocol
 * revision and authenticates keys in its own handler.
 */
export function apiKeyExemptFromVersion(path: string): boolean {
  return path === '/mcp' || path.startsWith('/mcp/') || path.startsWith('/mcp?')
}

// ── Deprecated aliases ───────────────────────────────────────────────────────────────────────────────
// Aliases live for six months or two minor releases, whichever is longer. The Sunset date is a fixed
// constant, so responses are reproducible.
export const DEPRECATION_SUNSET = 'Wed, 30 Jun 2027 00:00:00 GMT'

/** Headers announcing that a path (or verb) is a deprecated alias of `successor` (RFC 9745 + RFC 8594). */
export function deprecationHeaders(successor?: string): Record<string, string> {
  return {
    // Structured-field date (unix seconds): 2026-12-11, when the aliases were announced.
    Deprecation: '@1796947200',
    Sunset: DEPRECATION_SUNSET,
    // A verb change (PUT → PATCH) keeps the path, so there is no successor to link.
    ...(successor ? { Link: `<${successor}>; rel="successor-version"` } : {}),
  }
}

/**
 * Route option for a deprecated alias: `{ preHandler: deprecatedAlias('/admin/branding') }`. The alias
 * runs its successor's handler and only adds the headers.
 */
export function deprecatedAlias(successor?: string) {
  return async (_req: unknown, reply: FastifyReply): Promise<void> => {
    reply.headers(deprecationHeaders(successor))
  }
}
