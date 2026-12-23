// The origin route table. One origin serves the SPA, the API, the collab socket and the
// machine-facing endpoints. The dev proxy is built from this table, the Caddy and Kubernetes edge
// configs are checked against it, and the release probes are generated from it. Plain .mjs so all of
// them can import it without a build step.

/**
 * @typedef {Object} OriginRoute
 * @property {string} path        the public path prefix, exactly as the browser or an outside
 *                                system uses it
 * @property {'server'|'collab'|'web'} upstream
 * @property {boolean} strip      whether the edge removes `path` before forwarding (only /api)
 * @property {boolean} exact      true when the client also opens the bare path (e.g. `/collab`)
 * @property {boolean} ws         WebSocket upgrade
 * @property {string} why         why this row exists. Read it before deleting a row
 */

/**
 * A route served on a sibling host of the main origin. Kept in a separate table
 * because consumers of ORIGIN_ROUTES treat every row as a path.
 *
 * @typedef {Object} SiblingHost
 * @property {string} subdomain   prefixed to the site host: `s3` → s3.app.example.com
 * @property {string} upstream    compose/k8s service name
 * @property {number} port
 * @property {boolean} strip      false so far (see why)
 * @property {string} why
 */

/** @type {OriginRoute[]} */
export const ORIGIN_ROUTES = [
  {
    path: '/api',
    upstream: 'server',
    strip: true,
    exact: false,
    ws: false,
    why: 'The SPA and every API client call ${origin}/api/... (apiClient.ts and four siblings). The prefix is an EDGE concern: the server registers bare paths, its route tests use them, and mail already went out containing ${baseUrl}/api/... links. The public API version is part of the PATH BELOW /api — /api/v1/x reaches the server as /v1/x, which the server strips itself — so every edge needs no row of its own for /api/v1 and the strip column stays true.',
  },
  {
    path: '/collab',
    upstream: 'collab',
    // Not stripped, so /api stays the only special case. Hocuspocus ignores the path, so either
    // works at runtime, but every edge must agree.
    strip: false,
    exact: true,
    ws: true,
    why: 'The Yjs provider opens exactly ${origin}/collab — no trailing segment, which is why `exact` exists. Hocuspocus reads the document name from the protocol, not the path.',
  },
  {
    path: '/auth',
    upstream: 'server',
    strip: false,
    exact: false,
    ws: false,
    why: 'Top-level navigation (sign-in start, IdP callback, the SAML ACS the admin console already prints). The path must survive end to end or the redirect_uri the browser saw stops matching what the server reconstructs.',
  },
  {
    path: '/pub',
    upstream: 'server',
    strip: false,
    exact: false,
    ws: false,
    why: 'The crawler-facing HTML shell with per-page head tags. The static web container would serve a shell with no metadata.',
  },
  {
    path: '/robots.txt',
    upstream: 'server',
    strip: false,
    exact: true,
    ws: false,
    why: 'The server decides what may be indexed from the tenant\'s public switch. Served by the web container it becomes index.html with a 200, and the switch means nothing.',
  },
  {
    path: '/sitemap.xml',
    upstream: 'server',
    strip: false,
    exact: true,
    ws: false,
    why: 'Generated from the pages a tenant actually published — same switch as robots.txt.',
  },
  {
    path: '/.well-known/oauth-authorization-server',
    upstream: 'server',
    strip: false,
    exact: true,
    ws: false,
    why: 'RFC 8414 discovery for the MCP connector. The client fetches it before anything else, at a path the spec fixes.',
  },
  {
    path: '/.well-known/oauth-protected-resource',
    upstream: 'server',
    strip: false,
    exact: true,
    ws: false,
    why: 'RFC 9728 discovery, same flow.',
  },
  {
    path: '/mcp',
    upstream: 'server',
    strip: false,
    exact: true,
    ws: false,
    why: 'The MCP endpoint itself (documented as https://<tenant>/mcp). AI assistants are configured with this URL by hand, so it cannot move behind /api.',
  },
  {
    path: '/mcp/oauth',
    upstream: 'server',
    strip: false,
    exact: false,
    ws: false,
    why: 'authorize / token / register / consent. The metadata above advertises these absolute URLs, so they must resolve exactly as advertised.',
  },
  {
    path: '/',
    upstream: 'web',
    strip: false,
    exact: false,
    ws: false,
    why: 'The SPA, and the fallback: anything not claimed above is a client route and must answer index.html.',
  },
]

/**
 * Hosts beside the main origin.
 *
 * @type {SiblingHost[]}
 */
export const SIBLING_HOSTS = [
  {
    subdomain: 's3',
    upstream: 'seaweedfs',
    port: 8333,
    // Path-preserving: a presigned URL's SigV4 signature covers the path and Host header, so a
    // rewrite makes every upload fail with 403.
    strip: false,
    why: 'Attachments are uploaded and fetched by the browser through presigned URLs, so the object store needs a reachable public name. It cannot be a path on the main origin: the signature is bound to the host that signed it, and the server signs with the same name it reaches the store by (the compose proxy carries a network alias so both resolve).',
  },
]

/** Everything except the catch-all, in declaration order. */
export const PROXIED_ROUTES = ORIGIN_ROUTES.filter((r) => r.upstream !== 'web')

/** Health endpoints are probed directly by the orchestrator and are not edge routes. */
export const NOT_EDGE_ROUTES = ['/healthz', '/readyz']
