// Pre-launch deploy checks that can be observed over HTTP, run against a new deployment before
// cutover. The verdict functions are pure (headers/strings in, verdict out), and the CLI wires fetch()
// into them.

export interface CheckVerdict {
  pass: boolean
  detail: string
  // A row the run could not observe (the operator did not supply the input it needs). Not a pass.
  skipped?: boolean
}

// A response's header lookup is case-insensitive, so normalize to a lowercased map first. Accepts a real
// Headers instance (global fetch) or a plain header object (node / injected test fixtures).
export function lowerHeaders(h: Record<string, string | string[] | undefined> | Headers): Record<string, string> {
  const out: Record<string, string> = {}
  if (typeof Headers !== 'undefined' && h instanceof Headers) {
    h.forEach((v, k) => { out[k.toLowerCase()] = v })
    return out
  }
  for (const [k, v] of Object.entries(h as Record<string, string | string[] | undefined>)) {
    if (v == null) continue
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v)
  }
  return out
}

// Set-Cookie legitimately repeats, so it cannot go through `lowerHeaders` (joining would merge two
// cookies' attributes). Returns one entry per cookie, or [] when none was set.
export function setCookiesFrom(h: Record<string, string | string[] | undefined> | Headers): string[] {
  if (typeof Headers !== 'undefined' && h instanceof Headers) {
    const anyH = h as Headers & { getSetCookie?: () => string[] }
    if (typeof anyH.getSetCookie === 'function') return anyH.getSetCookie()
    const one = h.get('set-cookie')
    return one ? [one] : []
  }
  for (const [k, v] of Object.entries(h as Record<string, string | string[] | undefined>)) {
    if (k.toLowerCase() !== 'set-cookie' || v == null) continue
    return Array.isArray(v) ? v : [String(v)]
  }
  return []
}

// The first same-origin `/assets/...` reference in the served HTML. Asset filenames are hashed, so
// the cache row has to learn a real path from the document.
export function firstAssetPath(html: string): string | undefined {
  const m = html.match(/(?:src|href)=["'](\/assets\/[^"']+)["']/i)
  return m?.[1]
}

// Referrer-Policy tokens a browser recognises. A header with only unknown tokens falls back to the
// browser default, which is no better than having no header.
const REFERRER_POLICY_TOKENS = new Set([
  'no-referrer', 'no-referrer-when-downgrade', 'origin', 'origin-when-cross-origin',
  'same-origin', 'strict-origin', 'strict-origin-when-cross-origin', 'unsafe-url',
])

// Tokens that send the full URL cross-origin. Page ids and share tokens live in the path, so these
// would hand third parties the address of a document they were never granted.
const FULL_URL_REFERRER_POLICIES = new Set(['unsafe-url', 'no-referrer-when-downgrade'])

// A comma-separated Referrer-Policy is legal. The browser uses the last token it recognises.
// Returns undefined when no token is recognised.
export function effectiveReferrerPolicy(value: string): string | undefined {
  const known = value.split(',').map((t) => t.trim().toLowerCase()).filter((t) => REFERRER_POLICY_TOKENS.has(t))
  return known.length ? known[known.length - 1] : undefined
}

// One day. Anything shorter usually expires between two visits.
export const HSTS_MIN_MAX_AGE = 86400

// Row: security headers. nosniff and Referrer-Policy always, and HSTS present iff https.
// The values themselves are checked: `max-age=0` and `Referrer-Policy: unsafe-url` both switch
// the protection off while looking configured.
export function securityHeadersVerdict(headers: Record<string, string>, isHttps: boolean): CheckVerdict {
  const problems: string[] = []
  if ((headers['x-content-type-options'] || '').toLowerCase() !== 'nosniff') problems.push('missing X-Content-Type-Options: nosniff')

  const rpRaw = headers['referrer-policy']
  if (!rpRaw) problems.push('missing Referrer-Policy')
  else {
    const rp = effectiveReferrerPolicy(rpRaw)
    if (!rp) problems.push(`Referrer-Policy '${rpRaw}' names no recognised token — the browser falls back to its own default`)
    else if (FULL_URL_REFERRER_POLICIES.has(rp)) problems.push(`Referrer-Policy '${rp}' sends the FULL URL cross-origin — page ids and share tokens live in the path`)
  }

  const hstsRaw = headers['strict-transport-security']
  if (isHttps && !hstsRaw) problems.push('https response missing Strict-Transport-Security')
  if (!isHttps && hstsRaw) problems.push('non-https response should not carry HSTS (misleading)')
  if (isHttps && hstsRaw) {
    const m = hstsRaw.match(/max-age\s*=\s*"?(\d+)"?/i)
    if (!m) problems.push(`Strict-Transport-Security '${hstsRaw}' has no max-age — the directive is required, so the header does nothing`)
    else {
      const age = Number(m[1])
      // max-age=0 is the documented way to revoke HSTS.
      if (age === 0) problems.push('Strict-Transport-Security max-age=0 disables HSTS (tells the browser to forget the pin)')
      // First-party configs ship max-age=31536000 (app.ts, deploy/caddy/Caddyfile).
      else if (age < HSTS_MIN_MAX_AGE) problems.push(`Strict-Transport-Security max-age=${age} is below ${HSTS_MIN_MAX_AGE}s — too short to protect a returning visitor`)
      // Sessions live on tenant subdomains (t1.<host>), so an apex-only policy protects nothing.
      if (!/includesubdomains/i.test(hstsRaw)) problems.push('Strict-Transport-Security lacks includeSubDomains — tenant subdomains carry the sessions')
    }
  }

  return { pass: problems.length === 0, detail: problems.join('; ') || `nosniff + Referrer-Policy '${effectiveReferrerPolicy(headers['referrer-policy'] || '')}' present; HSTS ${isHttps ? `present (${headers['strict-transport-security']})` : 'absent'} (correct for ${isHttps ? 'https' : 'http'})` }
}


// Row: session/affinity cookie is host-only (no `Domain=` attribute), so t1's cookie can
// never be replayed at t2 (cross-subdomain leak). Pass = no Set-Cookie carries a Domain attribute.
export function cookieHostOnlyVerdict(setCookieHeaders: string[]): CheckVerdict {
  const leaky = setCookieHeaders.filter((c) => /;\s*domain=/i.test(c)).map((c) => c.split('=')[0])
  if (setCookieHeaders.length === 0) return { pass: true, detail: 'no Set-Cookie on this response (nothing to leak)' }
  return { pass: leaky.length === 0, detail: leaky.length ? `cookies set a Domain (cross-subdomain leak): ${leaky.join(', ')}` : 'all cookies are host-only (no Domain=)' }
}

// Row: an /api 404 stays JSON. An SPA catch-all serving index.html would break the uniform 404 that
// keeps resource existence hidden.
export function notFoundIsJsonVerdict(status: number, contentType: string): CheckVerdict {
  const isJson = /application\/json/i.test(contentType || '')
  const isHtml = /text\/html/i.test(contentType || '')
  return { pass: status === 404 && isJson && !isHtml, detail: `status=${status} content-type=${contentType || '(none)'}${isHtml ? ' — HTML! (SPA catch-all leaked into /api)' : ''}` }
}

// Cookies this product issues. All of them carry authority (session, second-factor step), so all must
// be HttpOnly and Secure. Matched by prefix so a new `wks_` cookie is covered automatically. Cookies
// we do not set (e.g. a load balancer affinity cookie) are out of scope.
//
// `mcp_flow` (routes/mcp-oauth-flow.ts) is a credential without the prefix. Every such exception must
// be listed here.
const OWN_COOKIE_PREFIX = 'wks_'
export const OWN_COOKIES_OUTSIDE_THE_PREFIX = ['mcp_flow'] as const

export function isOwnCookie(name: string): boolean {
  return name.startsWith(OWN_COOKIE_PREFIX) || (OWN_COOKIES_OUTSIDE_THE_PREFIX as readonly string[]).includes(name)
}

/** The name of a Set-Cookie line, e.g. `wks_sess=abc; Path=/` → `wks_sess`. */
function cookieName(line: string): string {
  return (line.split('=')[0] ?? '').trim()
}

// Row: our own cookies are HttpOnly, and Secure when the run is https. Secure is not required over
// http so that plaintext evaluation stacks can still pass.
export function cookieAttributesVerdict(setCookieHeaders: string[], isHttps: boolean): CheckVerdict {
  const ours = setCookieHeaders.filter((c) => isOwnCookie(cookieName(c)))
  if (ours.length === 0) {
    // Reported as skipped because none of our cookies was observed.
    return { pass: false, skipped: true, detail: `no ${OWN_COOKIE_PREFIX}* cookie observed — sign in and re-run with --set-cookie "<the Set-Cookie line>"` }
  }
  const problems: string[] = []
  for (const line of ours) {
    const name = cookieName(line)
    if (!/;\s*httponly\b/i.test(line)) problems.push(`${name} is missing HttpOnly (any script on the page can read the session)`)
    if (isHttps && !/;\s*secure\b/i.test(line)) problems.push(`${name} is missing Secure (it would travel over plain http)`)
  }
  return {
    pass: problems.length === 0,
    detail: problems.join('; ') || `${ours.length} ${OWN_COOKIE_PREFIX}* cookie(s) are HttpOnly${isHttps ? ' and Secure' : ' (Secure not required over http)'}`,
  }
}

// Row: a real API endpoint answers through the edge. The other /api rows only check response shape,
// and an edge that never routes to the server can still return a JSON 404.
export function apiReachableVerdict(status: number, contentType: string, body: string): CheckVerdict {
  const isHtml = /text\/html/i.test(contentType || '') || /^\s*<!doctype html/i.test(body)
  if (isHtml) return { pass: false, detail: `the SPA answered (status=${status}) — /api is not reaching the server; the edge is not stripping the prefix, or has no rule for it` }
  return { pass: status === 200, detail: status === 200 ? 'a real API endpoint answered through the edge' : `status=${status} content-type=${contentType || '(none)'}` }
}

// Row: caching. /api and /collab must not be cacheable, and hashed /assets must be long-cached.
export function cacheControlVerdict(pathKind: 'dynamic' | 'assets', cacheControl: string): CheckVerdict {
  const cc = (cacheControl || '').toLowerCase()
  if (pathKind === 'dynamic') {
    const ok = /no-store|no-cache|max-age=0|private/.test(cc)
    return { pass: ok, detail: ok ? `dynamic route is non-cacheable (${cc || 'no header'})` : `dynamic route is cacheable; it must be no-store/no-cache (got '${cc || 'none'}')` }
  }
  const m = cc.match(/max-age=(\d+)/)
  const longLived = (m ? Number(m[1]) : 0) >= 86400 || /immutable/.test(cc)
  return { pass: longLived, detail: longLived ? `assets are long-cached (${cc})` : `assets not long-cached — expected a large max-age/immutable (got '${cc || 'none'}')` }
}

// Row: noindex for public pages, via X-Robots-Tag or a robots meta tag in the initial HTML.
export function noindexVerdict(input: { xRobotsTag?: string; html?: string }): CheckVerdict {
  const header = /noindex/i.test(input.xRobotsTag || '')
  const meta = /<meta[^>]+name=["']robots["'][^>]*noindex/i.test(input.html || '') || /noindex/i.test(input.html?.match(/<meta[^>]+robots[^>]*>/i)?.[0] || '')
  const ok = header || meta
  return { pass: ok, detail: ok ? `noindex present (${header ? 'X-Robots-Tag' : 'meta'})` : 'no noindex in header or initial HTML — crawlers could index public pages' }
}

// ── Cloudflare edge rows ─────────────────────────────────────────────────────
// Opt-in (`--cloudflare`). With the flag on, a response that shows no sign of Cloudflare fails
// instead of skipping.

/** `cf-cache-status` values that mean the edge stored or served a stored copy of the response. */
const EDGE_CACHED = new Set(['HIT', 'MISS', 'EXPIRED', 'STALE', 'REVALIDATED', 'UPDATING'])

/** A route that must never be served from the edge's cache: the answer is the status, whichever it is. */
export function edgeBypassVerdict(headers: Record<string, string>): CheckVerdict {
  const status = (headers['cf-cache-status'] || '').toUpperCase()
  if (!status) return { pass: false, detail: 'no cf-cache-status header — this response did not come through Cloudflare (or the edge strips it), so the cache posture is unmeasured' }
  if (EDGE_CACHED.has(status)) return { pass: false, detail: `the edge cached this response (cf-cache-status: ${status}) — a Cache Rule must bypass everything except /assets/*` }
  return { pass: true, detail: `cf-cache-status: ${status} — the edge did not cache it` }
}

/** A hashed asset must be served from the edge on the second request. */
export function edgeAssetsCachedVerdict(second: Record<string, string>): CheckVerdict {
  const status = (second['cf-cache-status'] || '').toUpperCase()
  if (!status) return { pass: false, detail: 'no cf-cache-status header on the asset — the response did not come through Cloudflare' }
  return status === 'HIT'
    ? { pass: true, detail: 'the second request for a hashed asset was a cache HIT' }
    : { pass: false, detail: `the second request for a hashed asset was cf-cache-status: ${status}, not HIT — the bypass rule is swallowing /assets/*, or its cache TTL is off` }
}

/**
 * Rocket Loader and Email Obfuscation rewrite the document (they add scripts from /cdn-cgi/ and re-type
 * existing ones), which the shell's CSP then refuses. Their marks in the served HTML are the observation.
 * Email Obfuscation only fires on a document that contains an address, so a clean SPA shell does not
 * show it is off. Check that setting by hand.
 */
export function edgeNoInjectionVerdict(html: string): CheckVerdict {
  const marks: string[] = []
  if (/rocket-loader/i.test(html)) marks.push('rocket-loader')
  if (/\btype=["'][0-9a-f]{8,}-text\/javascript["']/i.test(html)) marks.push('scripts re-typed by Rocket Loader')
  if (/\/cdn-cgi\/scripts\//i.test(html)) marks.push('a /cdn-cgi/scripts/ include')
  if (/\/cdn-cgi\/l\/email-protection/i.test(html)) marks.push('email-protection rewrite')
  return marks.length
    ? { pass: false, detail: `the edge rewrote the document (${marks.join('; ')}) — turn Rocket Loader and Email Obfuscation off; the CSP refuses what they inject` }
    : { pass: true, detail: 'no Rocket Loader / Email Obfuscation marks in the served document' }
}

/**
 * A machine caller (Stripe, a SCIM client, an MCP client) must reach the origin. Bot Fight Mode answers such
 * a caller with a challenge, which Cloudflare marks with `cf-mitigated`. Whatever the origin says (400, 401,
 * 405, 503 …) is fine here. Being challenged before it could say anything is the failure.
 */
export function edgeNotChallengedVerdict(route: string, res: { status: number; headers: Record<string, string>; body: string }): CheckVerdict {
  const mitigated = res.headers['cf-mitigated']
  const challengePage = /<title>Just a moment\.\.\.<\/title>|cf-chl-|challenges\.cloudflare\.com/i.test(res.body)
  if (mitigated || challengePage) {
    return { pass: false, detail: `${route}: the edge challenged a machine caller (${mitigated ? `cf-mitigated: ${mitigated}` : 'challenge page'}, status ${res.status}) — Bot Fight Mode must not sit in front of this route` }
  }
  return { pass: true, detail: `${route}: reached the origin (status ${res.status}, not challenged)` }
}


// ── CLI orchestration ────────────────────────────────────────────────────────

export interface PreflightItem { name: string; verdict: CheckVerdict }

// A minimal fetch shape so tests can inject responses without a live server.
export type FetchLike = (url: string, init?: { redirect?: 'manual' | 'follow' | 'error'; method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
  status: number
  headers: Headers | Record<string, string | string[] | undefined>
  text: () => Promise<string>
}>

export interface PreflightOptions {
  // A published page marked noindex. The header is per page (routes/public.ts), so the operator names one.
  publicPageUrl?: string
  // Set-Cookie lines captured from a real sign-in, since the run cannot sign in itself. Replaying the
  // cookie at a second tenant host stays manual.
  setCookies?: string[]
  // The deployment sits behind Cloudflare: add the edge rows.
  cloudflare?: boolean
}

// Run the HTTP rows against a base URL. A network error fails that row only, so the full matrix prints.
export async function runHttpPreflight(
  baseUrl: string,
  fetchImpl: FetchLike,
  opts: PreflightOptions = {},
): Promise<PreflightItem[]> {
  const isHttps = baseUrl.startsWith('https://')
  const base = baseUrl.replace(/\/$/, '')
  const items: PreflightItem[] = []
  // Cookies from every response: a Domain= cookie on an unauthenticated route leaks just as widely.
  const observedCookies: string[] = []
  const run = async (name: string, fn: () => Promise<CheckVerdict>) => {
    try { items.push({ name, verdict: await fn() }) }
    catch (e) { items.push({ name, verdict: { pass: false, detail: `check errored: ${(e as Error).message}` } }) }
  }
  const get: FetchLike = async (url, init) => {
    const r = await fetchImpl(url, init)
    observedCookies.push(...setCookiesFrom(r.headers))
    return r
  }

  await run('security-headers', async () => {
    const r = await get(`${base}/api/healthz`)
    return securityHeadersVerdict(lowerHeaders(r.headers), isHttps)
  })
  // The app sets these headers on API responses itself, but the SPA document comes from a different
  // container (apps/web/nginx.conf), so check it separately.
  await run('document-security-headers', async () => {
    const r = await get(`${base}/`)
    return securityHeadersVerdict(lowerHeaders(r.headers), isHttps)
  })
  await run('api-reachable', async () => {
    const r = await get(`${base}/api/healthz`)
    return apiReachableVerdict(r.status, lowerHeaders(r.headers)['content-type'] || '', await r.text())
  })
  await run('api-404-json', async () => {
    const r = await get(`${base}/api/__preflight_definitely_missing__`)
    return notFoundIsJsonVerdict(r.status, lowerHeaders(r.headers)['content-type'] || '')
  })
  await run('api-no-cache', async () => {
    const r = await get(`${base}/api/healthz`)
    return cacheControlVerdict('dynamic', lowerHeaders(r.headers)['cache-control'] || '')
  })


  await run('assets-long-cache', async () => {
    const root = await get(`${base}/`)
    const asset = firstAssetPath(await root.text())
    if (!asset) return { pass: false, skipped: true, detail: 'no /assets/ reference in the served HTML — check the cache posture of a hashed asset by hand' }
    const r = await get(`${base}${asset}`)
    return cacheControlVerdict('assets', lowerHeaders(r.headers)['cache-control'] || '')
  })

  // Runs late so it sees the cookies every earlier row provoked.
  await run('cookie-host-only', async () => {
    const cookies = [...(opts.setCookies ?? []), ...observedCookies]
    if (cookies.length === 0) {
      return { pass: false, skipped: true, detail: 'no Set-Cookie observed — sign in and re-run with --set-cookie "<the Set-Cookie line>" (the t1→t2 replay half stays manual)' }
    }
    const v = cookieHostOnlyVerdict(cookies)
    return { ...v, detail: `${v.detail} [${cookies.length} cookie(s); replay at a second tenant host is still manual]` }
  })

  // Separate from the host-only row: a deployment can fail one and pass the other.
  await run('session-cookie-attributes', async () => {
    const cookies = [...(opts.setCookies ?? []), ...observedCookies]
    return cookieAttributesVerdict(cookies, isHttps)
  })

  await run('public-page-noindex', async () => {
    if (!opts.publicPageUrl) {
      return { pass: false, skipped: true, detail: 'no --public-page <url> given — the header is per-page, so name a published page whose noindex is ON' }
    }
    const r = await get(opts.publicPageUrl)
    return noindexVerdict({ xRobotsTag: lowerHeaders(r.headers)['x-robots-tag'], html: await r.text() })
  })

  if (opts.cloudflare) {
    // Cache-deception probes: an extension-based cache rule would store a dynamic route reached
    // under a static-looking extension.
    for (const [name, path] of [['edge-bypass-api', '/api/healthz'], ['edge-bypass-document', '/'], ['edge-bypass-extension', '/api/healthz/probe.css']] as const) {
      await run(name, async () => {
        const r = await get(`${base}${path}`)
        const v = edgeBypassVerdict(lowerHeaders(r.headers))
        return { ...v, detail: `${path}: ${v.detail}` }
      })
    }
    await run('edge-assets-cached', async () => {
      const root = await get(`${base}/`)
      const asset = firstAssetPath(await root.text())
      if (!asset) return { pass: false, skipped: true, detail: 'no /assets/ reference in the served HTML — check a hashed asset by hand (second request must be cf-cache-status: HIT)' }
      await get(`${base}${asset}`) // the first request may be the MISS that fills the cache
      const second = await get(`${base}${asset}`)
      return edgeAssetsCachedVerdict(lowerHeaders(second.headers))
    })
    await run('edge-no-injection', async () => {
      const r = await get(`${base}/`)
      return edgeNoInjectionVerdict(await r.text())
    })
    // A plain script's user agent, like MCP clients send.
    const machineRoutes: (readonly [string, 'GET' | 'POST'])[] = [
      ['/mcp', 'POST'],
    ]
    for (const [route, method] of machineRoutes) {
      await run(`edge-machine-${route.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '')}`, async () => {
        const r = await get(`${base}${route}`, { method, headers: { 'user-agent': 'preflight/1 (machine caller probe)', ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) }, ...(method === 'POST' ? { body: '{}' } : {}) })
        return edgeNotChallengedVerdict(route, { status: r.status, headers: lowerHeaders(r.headers), body: await r.text() })
      })
    }
  }

  return items
}

export function formatReport(items: PreflightItem[]): { text: string; allPass: boolean; skipped: number } {
  const label = (i: PreflightItem) => (i.verdict.skipped ? 'SKIP' : i.verdict.pass ? 'PASS' : 'FAIL')
  const lines = items.map((i) => `${label(i)}  ${i.name.padEnd(20)} ${i.verdict.detail}`)
  // Skipped rows are excluded from allPass and counted separately for the caller's exit code.
  const skipped = items.filter((i) => i.verdict.skipped).length
  const allPass = items.every((i) => i.verdict.skipped || i.verdict.pass)
  return { text: lines.join('\n'), allPass, skipped }
}
