import { lookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { request as httpRequest } from 'node:http'

// SSRF-guarded fetch for server-side requests to user- or operator-supplied URLs (external
// embeds, PlantUML/Kroki, OIDC, webhooks, custom AI endpoints). Refuses non-https URLs and hosts
// that resolve to private, loopback, link-local or cloud-metadata addresses. DNS resolution is
// injectable for tests.

// Whether a literal IP is in a blocked range. One blocklist for every guarded fetch so callers
// cannot drift apart. Anything that parses as neither IPv4 nor IPv6 is blocked.
//
// IPv4: this-network, private, loopback, link-local (incl. 169.254.169.254 cloud metadata), CGNAT,
// IETF protocol assignments, documentation (TEST-NET-1/2/3), the 6to4 relay anycast, benchmarking
// (198.18.0.0/15), multicast (224.0.0.0/4) and reserved (240.0.0.0/4, incl. 255.255.255.255).
// IPv6: unspecified/loopback, IPv4-compatible (blocked outright), IPv4-mapped, IPv4-translated and
// NAT64 64:ff9b::/96 (all re-checked as v4), local-use NAT64 64:ff9b:1::/48, discard-only
// 100::/64, Teredo 2001::/32 (embedded addresses are obfuscated, so blocked outright),
// documentation 2001:db8::/32, 6to4 2002::/16 (embedded v4 re-checked), ULA fc00::/7, link-local
// fe80::/10, deprecated site-local fec0::/10 and multicast ff00::/8.
export function isBlockedIp(ip: string): boolean {
  const v4 = parseIpv4(ip)
  if (v4) return isBlockedIpv4(v4)
  const v6 = parseIpv6(ip)
  if (!v6) return true // fail closed
  return isBlockedIpv6(v6)
}

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN))
  return octets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255) ? octets : null
}

function isBlockedIpv4([a, b, c]: number[]): boolean {
  if (a === 0 || a === 10 || a === 127) return true                   // this-network / private / loopback
  if (a === 169 && b === 254) return true                              // link-local + cloud metadata
  if (a === 172 && b! >= 16 && b! <= 31) return true                   // private
  if (a === 192 && b === 168) return true                              // private
  if (a === 100 && b! >= 64 && b! <= 127) return true                  // CGNAT 100.64.0.0/10
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true        // IETF assignments / TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true                   // 6to4 relay anycast
  if (a === 198 && (b === 18 || b === 19)) return true                 // benchmarking 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true                  // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true                   // TEST-NET-3
  if (a! >= 224) return true                                           // multicast 224/4 + reserved 240/4 (incl. broadcast)
  return false
}

// Parse any textual IPv6 form (compressed `::`, an embedded dotted-quad tail, a `%zone` suffix) into
// its eight 16-bit groups, or null when it is not an IPv6 address.
function parseIpv6(ip: string): number[] | null {
  let s = ip.toLowerCase()
  const zone = s.indexOf('%')
  if (zone !== -1) s = s.slice(0, zone)
  if (!s.includes(':')) return null
  const lastColon = s.lastIndexOf(':')
  const maybeV4 = s.slice(lastColon + 1)
  if (maybeV4.includes('.')) {
    // Rewrite an embedded dotted-quad tail (`::ffff:1.2.3.4`) as its two hex groups.
    const v4 = parseIpv4(maybeV4)
    if (!v4) return null
    s = s.slice(0, lastColon + 1) + ((v4[0]! << 8) | v4[1]!).toString(16) + ':' + ((v4[2]! << 8) | v4[3]!).toString(16)
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const toGroups = (part: string): number[] | null => {
    if (part === '') return []
    const out: number[] = []
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null
      out.push(parseInt(g, 16))
    }
    return out
  }
  const head = toGroups(halves[0]!)
  const rest = halves.length === 2 ? toGroups(halves[1]!) : []
  if (!head || !rest) return null
  const explicit = head.length + rest.length
  if (halves.length === 1) return explicit === 8 ? head : null
  if (explicit > 7) return null
  return [...head, ...new Array<number>(8 - explicit).fill(0), ...rest]
}

function embeddedV4(hi: number, lo: number): number[] {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]
}

function isBlockedIpv6(g: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number]
  const firstFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
  if (firstFiveZero && g5 === 0) return true                                       // ::/96: unspecified, loopback, IPv4-compatible
  if (firstFiveZero && g5 === 0xffff) return isBlockedIpv4(embeddedV4(g6, g7))      // IPv4-mapped ::ffff:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return isBlockedIpv4(embeddedV4(g6, g7)) // IPv4-translated ::ffff:0:0:0/96
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return isBlockedIpv4(embeddedV4(g6, g7)) // NAT64 64:ff9b::/96
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true                          // local-use NAT64 64:ff9b:1::/48
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return true                  // discard-only 100::/64
  if (g0 === 0x2001 && g1 === 0) return true                                         // Teredo 2001::/32
  if (g0 === 0x2001 && g1 === 0xdb8) return true                                     // documentation 2001:db8::/32
  if (g0 === 0x2002) return isBlockedIpv4(embeddedV4(g1, g2))                        // 6to4 2002::/16
  if ((g0 & 0xfe00) === 0xfc00) return true                                          // ULA fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return true                                          // link-local fe80::/10
  if ((g0 & 0xffc0) === 0xfec0) return true                                          // site-local fec0::/10 (deprecated)
  if ((g0 & 0xff00) === 0xff00) return true                                          // multicast ff00::/8
  return false
}

type Resolver = (host: string) => Promise<string[]>
const defaultResolve: Resolver = async (host) => (await lookup(host, { all: true })).map((a) => a.address)

export interface GuardOpts {
  resolve?: Resolver
  // Operator-only setting (not settable by tenants): allow private and loopback destinations for
  // this fetch, e.g. a self-hosted IdP on the same network. Defaults to false.
  allowPrivate?: boolean
}

// Resolve and validate a URL, returning it with the resolved IPs so the caller can pin the
// connection to them (the IP that was checked is the IP connected to, defeating DNS rebinding).
// https only. Every resolved IP must be public unless private destinations are allowed.
export async function resolveGuarded(raw: string, opts: GuardOpts = {}): Promise<{ url: URL; ips: string[] }> {
  let u: URL
  try { u = new URL(raw) } catch { throw Object.assign(new Error('invalid URL'), { statusCode: 400, code: 'invalid_url' }) }
  if (u.protocol !== 'https:') throw Object.assign(new Error('only https is allowed'), { statusCode: 400, code: 'scheme_blocked' })
  const ips = await (opts.resolve ?? defaultResolve)(u.hostname)
  if (ips.length === 0) throw Object.assign(new Error('host did not resolve'), { statusCode: 400, code: 'dns_unresolved' })
  if (!opts.allowPrivate) {
    for (const ip of ips) {
      if (isBlockedIp(ip)) throw Object.assign(new Error('host resolves to a blocked address'), { statusCode: 400, code: 'ssrf_blocked' })
    }
  }
  return { url: u, ips }
}

// https only, and every resolved IP must be public (a domain can point at a private IP).
// Throws on violation and returns the parsed URL.
export async function assertSafeUrl(raw: string, opts: GuardOpts = {}): Promise<URL> {
  return (await resolveGuarded(raw, opts)).url
}

// A `lookup` that always returns the pre-validated IPs and never queries DNS again, so a resolver
// cannot answer public at validation and private at connect time. TLS still verifies against the
// URL's hostname, so pinning does not weaken it.
export function pinnedLookup(ips: string[]): (hostname: string, options: unknown, cb: (...a: unknown[]) => void) => void {
  const fam = (ip: string) => (ip.includes(':') ? 6 : 4)
  return (_hostname, options, cb) => {
    if (options && typeof options === 'object' && (options as { all?: boolean }).all) {
      cb(null, ips.map((address) => ({ address, family: fam(address) })))
    } else {
      cb(null, ips[0]!, fam(ips[0]!))
    }
  }
}

// Read an async byte stream into a string, refusing to buffer more than maxBytes.
export async function readCapped(source: AsyncIterable<Uint8Array>, maxBytes: number): Promise<string> {
  let received = 0
  const chunks: Buffer[] = []
  for await (const chunk of source) {
    received += chunk.length
    if (received > maxBytes) throw Object.assign(new Error('response body too large'), { statusCode: 502, code: 'body_too_large' })
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

// SSRF-guarded fetch with a time limit and no credentials or cookies forwarded. Route-level
// authorization happens before the call. The connection is pinned to the validated IPs, since a
// bare fetch(url) would resolve the hostname again. Redirects are refused (`redirect_blocked`)
// so a 30x cannot bounce to an unvalidated host. The body is read under a byte cap and the whole
// exchange under a deadline. Callers may apply tighter limits.
export async function safeFetch(
  raw: string,
  opts: { resolve?: Resolver; timeoutMs?: number; maxBytes?: number } = {},
): Promise<Response> {
  const { url, ips } = await resolveGuarded(raw, { resolve: opts.resolve }) // never allowPrivate here
  const res = await pinnedStreamingRequest(url, ips, { method: 'GET', headers: SAFE_FETCH_HEADERS }, {
    timeoutMs: opts.timeoutMs ?? 5000,
    maxBytes: opts.maxBytes ?? 1024 * 1024,
  })
  // node:https does not decompress and the byte cap counts wire bytes, so ask for identity and
  // refuse a compressed body.
  const encoding = (res.headers.get('content-encoding') ?? 'identity').trim().toLowerCase()
  if (encoding !== 'identity' && encoding !== '') {
    await res.body?.cancel().catch(() => {})
    throw Object.assign(new Error('compressed response refused'), { statusCode: 502, code: 'encoding_refused' })
  }
  return res
}

// The only headers safeFetch sends (never Authorization or Cookie). node:https sends no
// user-agent or accept by default, and some providers refuse requests without them.
export const SAFE_FETCH_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'user-agent': 'Wikistead/1 (+server-side embed fetch)',
  accept: 'text/html,application/json;q=0.9,application/xml;q=0.9,text/xml;q=0.9,text/plain;q=0.8,*/*;q=0.1',
  'accept-encoding': 'identity',
})

// SSRF-guarded GET of a JSON document for admin-supplied URLs the server fetches itself (OIDC
// discovery, JWKS). https only, pinned to the validated IPs, body capped, no credentials, no
// redirects. Throws with statusCode/code on any violation.
export async function safeFetchJson(
  raw: string,
  opts: GuardOpts & { timeoutMs?: number; maxBytes?: number } = {},
): Promise<unknown> {
  const { url, ips } = await resolveGuarded(raw, opts)
  const maxBytes = opts.maxBytes ?? 256 * 1024
  const timeoutMs = opts.timeoutMs ?? 5000
  const body = await new Promise<string>((resolve, reject) => {
    const req = httpsRequest(
      url,
      { method: 'GET', lookup: pinnedLookup(ips) as never, headers: {} }, // pinned IP; no creds
      (res) => {
        const status = res.statusCode ?? 0
        // Refuse redirects: a 30x could point past the guard to a private host.
        if (status >= 300 && status < 400) { res.destroy(); reject(Object.assign(new Error('redirect not allowed'), { statusCode: 502, code: 'redirect_blocked' })); return }
        if (status < 200 || status >= 300) { res.destroy(); reject(Object.assign(new Error(`HTTP ${status}`), { statusCode: 502, code: 'bad_status', httpStatus: status })); return }
        readCapped(res, maxBytes).then(resolve, (e) => { res.destroy(); reject(e) })
      },
    )
    req.on('error', reject)
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timeout'), { statusCode: 504, code: 'timeout' })))
    req.end()
  })
  try {
    return JSON.parse(body)
  } catch {
    throw Object.assign(new Error('response was not valid JSON'), { statusCode: 502, code: 'invalid_json' })
  }
}

// Convert a Fetch BodyInit from openid-client into something node:https can write. The token
// exchange sends a form body (string | URLSearchParams), and GET requests have none.
function normalizeBody(body: unknown): string | Buffer | undefined {
  if (body == null) return undefined
  if (typeof body === 'string') return body
  if (body instanceof URLSearchParams) return body.toString()
  if (body instanceof Uint8Array) return Buffer.from(body)
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body))
  return String(body)
}

// A Fetch-compatible function for openid-client's `customFetch`. The login flow fetches discovery,
// JWKS and the token endpoint, all derived from the issuer, and this one function guards all of
// them: a public discovery document could otherwise point `jwks_uri` or `token_endpoint` at an
// internal address. Every call re-validates its URL and pins the socket, so
// `OIDC_ALLOW_PRIVATE_ISSUER` applies to all three requests equally.
//
// Unlike safeFetch, this forwards the caller's headers and body: the client-auth header and token
// form body are meant for the IdP. Redirects are returned as-is for `redirect: 'manual'`, and the
// body is capped.
export function guardedFetch(
  guard: GuardOpts & { maxBytes?: number; timeoutMs?: number } = {},
): (url: string | URL, options?: { method?: string; headers?: Record<string, string>; body?: unknown; redirect?: string; signal?: AbortSignal | null }) => Promise<Response> {
  return async (rawUrl, options = {}) => {
    const { url, ips } = await resolveGuarded(String(rawUrl), guard) // https-only + SSRF + returns IPs to pin
    // The SSRF check above runs first. Only then honor an already-aborted signal (openid-client's
    // timeout) without opening a socket.
    if (options.signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' })
    const maxBytes = guard.maxBytes ?? 512 * 1024
    const timeoutMs = guard.timeoutMs ?? 8000
    const method = (options.method ?? 'GET').toUpperCase()
    const headers: Record<string, string> = { ...(options.headers ?? {}) }
    const body = normalizeBody(options.body)
    if (body != null) headers['content-length'] = String(Buffer.byteLength(body)) // node:https: set len (avoid chunked)
    return new Promise<Response>((resolve, reject) => {
      const req = httpsRequest(url, { method, headers, lookup: pinnedLookup(ips) as never }, (res) => {
        readCapped(res, maxBytes).then(
          (text) => {
            const h = new Headers()
            for (const [k, v] of Object.entries(res.headers)) {
              if (Array.isArray(v)) for (const vv of v) h.append(k, vv)
              else if (v != null) h.set(k, String(v))
            }
            resolve(new Response(text, { status: res.statusCode ?? 502, statusText: res.statusMessage ?? '', headers: h }))
          },
          (e) => { res.destroy(); reject(e) },
        )
      })
      req.on('error', reject)
      req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timeout'), { statusCode: 504, code: 'timeout' })))
      if (options.signal) options.signal.addEventListener('abort', () => req.destroy(Object.assign(new Error('aborted'), { code: 'aborted' })), { once: true })
      if (body != null) req.write(body)
      req.end()
    })
  }
}

// Resolve the admin-supplied `base_url` of the `openai-compatible` AI provider. https: goes
// through resolveGuarded unchanged. http: is refused unless `opts.allowPrivate` is set, which
// callers only do after checking AI_CUSTOM_ENDPOINT_ALLOWED (ai/custom-endpoint-flag.ts). http:
// then gets the same unrestricted treatment as https: with allowPrivate. No address check is
// added because the operator flag already gates the provider setting itself.
export async function resolveCustomEndpoint(raw: string, opts: GuardOpts = {}): Promise<{ url: URL; ips: string[] }> {
  let u: URL
  try { u = new URL(raw) } catch { throw Object.assign(new Error('invalid URL'), { statusCode: 400, code: 'invalid_url' }) }
  if (u.protocol === 'https:') return resolveGuarded(raw, opts)
  if (u.protocol !== 'http:' || !opts.allowPrivate) {
    throw Object.assign(new Error('only https is allowed'), { statusCode: 400, code: 'scheme_blocked' })
  }
  const ips = await (opts.resolve ?? defaultResolve)(u.hostname)
  if (ips.length === 0) throw Object.assign(new Error('host did not resolve'), { statusCode: 400, code: 'dns_unresolved' })
  return { url: u, ips }
}

// Normalize Headers | Record | [string,string][] into the plain object Node's `request()` expects.
function normalizeHeaders(headers: HeadersInit | undefined): Record<string, string> {
  if (headers == null) return {}
  if (headers instanceof Headers) {
    const out: Record<string, string> = {}
    headers.forEach((v, k) => { out[k] = v })
    return out
  }
  if (Array.isArray(headers)) return Object.fromEntries(headers)
  return { ...headers }
}

// A streaming Fetcher (see `Fetcher` in ai/providers.ts) for the `openai-compatible` provider.
// Built on resolveCustomEndpoint and pinnedLookup instead of guardedFetch, which cannot speak
// http: and buffers the whole body (SSE needs incremental reads). A wall-clock deadline and a
// cumulative byte cap, each independent, destroy the socket when hit, so a hung or endless
// upstream cannot hold a connection or grow memory without bound.
export function streamingCustomEndpointFetch(
  opts: GuardOpts & { timeoutMs: number; maxBytes: number },
): (url: string, init?: RequestInit) => Promise<Response> {
  return async (rawUrl, init = {}) => {
    const { url, ips } = await resolveCustomEndpoint(rawUrl, opts)
    return pinnedStreamingRequest(url, ips, init, opts)
  }
}

// Shared transport for streamingCustomEndpointFetch and safeFetch: one request over a socket
// pinned to validated IPs, a streamed body with a byte cap and a deadline that both destroy the
// socket, and redirects refused. TLS verifies against the URL's hostname (also sent as SNI).
function pinnedStreamingRequest(
  url: URL,
  ips: string[],
  init: RequestInit,
  limits: { timeoutMs: number; maxBytes: number },
): Promise<Response> {
  const transport = url.protocol === 'https:' ? httpsRequest : httpRequest
  const method = init.method ?? 'GET'
  const headers = normalizeHeaders(init.headers)
  const bodyBuf = normalizeBody(init.body)
  return new Promise<Response>((resolve, reject) => {
    let settled = false // guards the deadline handler's reject() from firing against an already-settled promise
    let abortStream: ((err: Error) => void) | undefined // set once a body stream exists
    const req = transport(url, { method, headers, lookup: pinnedLookup(ips) as never }, (res) => {
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400) {
        clearTimeout(deadline); res.destroy()
        reject(Object.assign(new Error('redirect not allowed'), { statusCode: 502, code: 'redirect_blocked' }))
        return
      }
      let received = 0
      // One terminal transition per stream. After the cap trips, res.destroy() can still emit
      // 'end'/'error'/'close', and a second controller.close()/error() throws ERR_INVALID_STATE
      // inside a socket callback, crashing the process. Every terminal path goes through finish().
      let finished = false
      let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined
      const finish = (err?: Error) => {
        if (finished) return
        finished = true
        clearTimeout(deadline)
        if (err) { res.destroy(); controllerRef?.error(err) }
        else controllerRef?.close()
      }
      abortStream = finish
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controllerRef = controller
          res.on('data', (chunk: Buffer) => {
            if (finished) return
            received += chunk.length
            if (received > limits.maxBytes) {
              // Stopping the enqueue is not enough, so destroy the socket: an unread response would otherwise
              // keep the connection and its buffers open indefinitely.
              finish(Object.assign(new Error('response body too large'), { statusCode: 502, code: 'body_too_large' }))
              return
            }
            controller.enqueue(new Uint8Array(chunk))
          })
          res.on('end', () => finish())
          res.on('error', (e) => finish(e))
          // A socket closed without 'end' (peer reset, our deadline) must not leave the reader waiting.
          res.on('close', () => finish(Object.assign(new Error('connection closed before the body ended'), { code: 'connection_closed' })))
        },
        cancel() { finished = true; clearTimeout(deadline); res.destroy() },
      })
      settled = true
      // rawHeaders keeps repeated headers (e.g. two Set-Cookie values), which res.headers would join.
      // Same handling as guardedFetch.
      const responseHeaders = new Headers()
      for (let i = 0; i < res.rawHeaders.length; i += 2) responseHeaders.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!)
      // The Response constructor throws for a body with a null-body status (204/205) or a status
      // outside 200-599, and a throw here would be uncaught inside a socket callback.
      try {
        if (status === 204 || status === 205) {
          finished = true; clearTimeout(deadline); res.destroy()
          resolve(new Response(null, { status, headers: responseHeaders }))
        } else {
          resolve(new Response(stream, { status, headers: responseHeaders }))
        }
      } catch {
        finished = true; clearTimeout(deadline); res.destroy()
        reject(Object.assign(new Error(`HTTP ${status}`), { statusCode: 502, code: 'bad_status', httpStatus: status }))
      }
    })
    // Wall-clock deadline from connect to the last byte, because a slow-drip upstream resets a socket
    // idle timeout. Before headers it rejects the pending promise. Mid-stream (`settled`
    // already true) it errors the body stream once through finish() before destroying the socket.
    const deadline = setTimeout(() => {
      abortStream?.(Object.assign(new Error('deadline exceeded'), { statusCode: 504, code: 'deadline_exceeded' }))
      req.destroy(Object.assign(new Error('deadline exceeded'), { statusCode: 504, code: 'deadline_exceeded' }))
      if (!settled) reject(Object.assign(new Error('deadline exceeded'), { statusCode: 504, code: 'deadline_exceeded' }))
    }, limits.timeoutMs)
    req.on('error', (e) => { clearTimeout(deadline); reject(e) })
    if (bodyBuf) req.end(bodyBuf)
    else req.end()
  })
}
