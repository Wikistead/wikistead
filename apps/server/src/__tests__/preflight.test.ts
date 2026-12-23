import { describe, it, expect } from 'vitest'
import {
  lowerHeaders,
  securityHeadersVerdict,
  cookieHostOnlyVerdict,
  cookieAttributesVerdict,
  notFoundIsJsonVerdict,
  cacheControlVerdict,
  noindexVerdict,
  runHttpPreflight,
  formatReport,
  setCookiesFrom,
  firstAssetPath,
  edgeBypassVerdict,
  edgeAssetsCachedVerdict,
  edgeNoInjectionVerdict,
  edgeNotChallengedVerdict,
  type FetchLike,
} from '../deploy/preflight.js'

describe('lowerHeaders', () => {
  it('lowercases keys and joins array values (plain object)', () => {
    expect(lowerHeaders({ 'X-Content-Type-Options': 'nosniff', 'Set-Cookie': ['a=1', 'b=2'] })).toEqual({
      'x-content-type-options': 'nosniff',
      'set-cookie': 'a=1, b=2',
    })
  })
  it('reads a real Headers instance', () => {
    const h = new Headers({ 'Referrer-Policy': 'no-referrer' })
    expect(lowerHeaders(h)['referrer-policy']).toBe('no-referrer')
  })
})

describe('securityHeadersVerdict', () => {
  // The values the product ships (app.ts / deploy/caddy/Caddyfile).
  const good = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'strict-transport-security': 'max-age=31536000; includeSubDomains' }
  it('passes a compliant https response', () => {
    expect(securityHeadersVerdict(good, true).pass).toBe(true)
  })
  it('passes http without hsts and fails http with hsts (misleading)', () => {
    const { ['strict-transport-security']: _omit, ...noHsts } = good
    expect(securityHeadersVerdict(noHsts, false).pass).toBe(true)
    expect(securityHeadersVerdict(good, false).pass).toBe(false)
  })
  // Settings that disable the protection while still looking configured.
  it('fails HSTS values that disable or under-serve the policy', () => {
    const withHsts = (v: string) => securityHeadersVerdict({ ...good, 'strict-transport-security': v }, true)
    expect(withHsts('max-age=0').pass, 'max-age=0 revokes the policy').toBe(false)
    expect(withHsts('max-age=0').detail).toContain('disables HSTS')
    expect(withHsts('max-age=60; includeSubDomains').pass, 'expires between two visits').toBe(false)
    expect(withHsts('includeSubDomains').pass, 'no max-age at all').toBe(false)
    expect(withHsts('max-age=31536000').pass, 'apex-only policy leaves the tenant subdomains open').toBe(false)
    expect(withHsts('max-age=31536000').detail).toContain('includeSubDomains')
    // the shipped value is accepted
    expect(withHsts('max-age=31536000; includeSubDomains').pass).toBe(true)
    expect(withHsts('max-age=86400; includeSubDomains').pass, 'exactly the floor').toBe(true)
  })
  it('fails Referrer-Policy values that hand the full URL to a third party', () => {
    const withRp = (v: string) => securityHeadersVerdict({ ...good, 'referrer-policy': v }, true)
    expect(withRp('unsafe-url').pass).toBe(false)
    expect(withRp('unsafe-url').detail).toContain('FULL URL')
    expect(withRp('no-referrer-when-downgrade').pass, 'full URL cross-origin whenever it is not a downgrade').toBe(false)
    expect(withRp('bogus-policy').pass, 'unrecognised: the browser silently uses its own default').toBe(false)
    // In a list the last recognised token wins.
    expect(withRp('strict-origin, unsafe-url').pass).toBe(false)
    expect(withRp('unsafe-url, strict-origin-when-cross-origin').pass).toBe(true)
    // values that send at most the origin are accepted
    for (const ok of ['no-referrer', 'same-origin', 'strict-origin', 'origin', 'origin-when-cross-origin', 'strict-origin-when-cross-origin']) {
      expect(withRp(ok).pass, ok).toBe(true)
    }
  })
  it('fails when nosniff / Referrer-Policy missing, or https lacks HSTS', () => {
    const { ['x-content-type-options']: _n, ...noSniff } = good
    const { ['referrer-policy']: _r, ...noRp } = good
    const { ['strict-transport-security']: _h, ...noHsts } = good
    expect(securityHeadersVerdict(noSniff, true).pass).toBe(false)
    expect(securityHeadersVerdict(noRp, true).pass).toBe(false)
    expect(securityHeadersVerdict(noHsts, true).pass).toBe(false)
  })
})

describe('cookieHostOnlyVerdict (cross-subdomain leak)', () => {
  it('passes host-only cookies (no Domain=)', () => {
    expect(cookieHostOnlyVerdict(['sid=abc; Path=/; HttpOnly; Secure']).pass).toBe(true)
  })
  it('fails a cookie that sets a Domain (would leak across tenants)', () => {
    const v = cookieHostOnlyVerdict(['sid=abc; Domain=.wikistead.com; Path=/'])
    expect(v.pass).toBe(false)
    expect(v.detail).toContain('sid')
  })
  it('passes when there are no cookies at all', () => {
    expect(cookieHostOnlyVerdict([]).pass).toBe(true)
  })
})

describe('cookieAttributesVerdict', () => {
  const sess = (attrs: string) => `wks_sess=abc; Path=/${attrs}`

  it('passes the posture the product actually sets', () => {
    expect(cookieAttributesVerdict([sess('; HttpOnly; Secure; SameSite=Lax')], true).pass).toBe(true)
  })

  it('fails a session cookie any script on the page can read', () => {
    const v = cookieAttributesVerdict([sess('; Secure')], true)
    expect(v.pass).toBe(false)
    expect(v.detail).toContain('HttpOnly')
  })

  it('fails an https deployment whose session cookie is not Secure', () => {
    const v = cookieAttributesVerdict([sess('; HttpOnly')], true)
    expect(v.pass).toBe(false)
    expect(v.detail).toContain('Secure')
  })

  it('does not require Secure over http', () => {
    expect(cookieAttributesVerdict([sess('; HttpOnly')], false).pass).toBe(true)
  })

  it('checks every cookie this product issues, not just the session', () => {
    // `mcp_flow` does not follow the naming convention.
    for (const name of ['wks_factor', 'mcp_flow']) {
      const v = cookieAttributesVerdict([`${name}=x; Path=/; Secure`], true)
      expect(v.pass, `${name} was not checked`).toBe(false)
      expect(v.detail).toContain(name)
    }
  })

  it('leaves cookies the product did not set alone', () => {
    // Load balancer affinity cookies are routing hints and carry no credential.
    const v = cookieAttributesVerdict([`INGRESSCOOKIE=abc; Path=/`, sess('; HttpOnly; Secure')], true)
    expect(v.pass).toBe(true)
  })

  it('skips rather than passes when it saw no cookie of ours', () => {
    const v = cookieAttributesVerdict([`INGRESSCOOKIE=abc; Path=/`], true)
    expect(v.pass).toBe(false)
    expect(v.skipped).toBe(true)
    expect(cookieAttributesVerdict([], true).skipped).toBe(true)
  })
})

describe('notFoundIsJsonVerdict (uniform 404, no SPA catch-all in /api)', () => {
  it('passes a JSON 404', () => {
    expect(notFoundIsJsonVerdict(404, 'application/json; charset=utf-8').pass).toBe(true)
  })
  it('fails an HTML 404 (SPA index.html leaked into /api)', () => {
    expect(notFoundIsJsonVerdict(404, 'text/html').pass).toBe(false)
  })
  it('fails a non-404 status', () => {
    expect(notFoundIsJsonVerdict(200, 'application/json').pass).toBe(false)
  })
})

describe('cacheControlVerdict', () => {
  it('dynamic route passes when non-cacheable, fails when cacheable', () => {
    expect(cacheControlVerdict('dynamic', 'no-store').pass).toBe(true)
    expect(cacheControlVerdict('dynamic', 'private, no-cache').pass).toBe(true)
    expect(cacheControlVerdict('dynamic', 'public, max-age=3600').pass).toBe(false)
    expect(cacheControlVerdict('dynamic', '').pass).toBe(false)
  })
  it('assets pass when long-lived/immutable, fail when short/none', () => {
    expect(cacheControlVerdict('assets', 'public, max-age=31536000, immutable').pass).toBe(true)
    expect(cacheControlVerdict('assets', 'max-age=60').pass).toBe(false)
    expect(cacheControlVerdict('assets', 'no-store').pass).toBe(false)
  })
})

describe('noindexVerdict (public-page noindex)', () => {
  it('passes via X-Robots-Tag header', () => {
    expect(noindexVerdict({ xRobotsTag: 'noindex, nofollow' }).pass).toBe(true)
  })
  it('passes via a robots meta in the initial HTML', () => {
    expect(noindexVerdict({ html: '<head><meta name="robots" content="noindex"></head>' }).pass).toBe(true)
  })
  it('fails when neither header nor HTML carries noindex', () => {
    expect(noindexVerdict({ html: '<head><title>public</title></head>' }).pass).toBe(false)
    expect(noindexVerdict({}).pass).toBe(false)
  })
})

describe('runHttpPreflight (orchestration with an injected fetch)', () => {
  const okHeaders = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'strict-transport-security': 'max-age=31536000; includeSubDomains', 'cache-control': 'no-store' }
  it('reports pass for a compliant https deployment', async () => {
    const notServed = [
      '_missing_',
    ]
    const fetchImpl: FetchLike = async (url) => notServed.some((s) => url.includes(s))
      ? { status: 404, headers: { 'content-type': 'application/json' }, text: async () => '{}' }
      : { status: 200, headers: okHeaders, text: async () => 'ok' }
    const items = await runHttpPreflight('https://t1.example', fetchImpl)
    const { allPass, skipped } = formatReport(items)
    expect(allPass).toBe(true)
    expect(items.map((i) => i.name)).toEqual(['security-headers', 'document-security-headers', 'api-reachable', 'api-404-json', 'api-no-cache', 'assets-long-cache', 'cookie-host-only', 'session-cookie-attributes', 'public-page-noindex'])
    // The probe-dependent rows were not observed here and are marked skipped.
    expect(skipped).toBe(4)
    expect(items.filter((i) => i.verdict.skipped).map((i) => i.name)).toEqual(['assets-long-cache', 'cookie-host-only', 'session-cookie-attributes', 'public-page-noindex'])
  })
  // Catches a broken /api prefix: a JSON 404 everywhere satisfies the shape checks of the other rows.
  it('fails api-reachable on a broken edge (JSON 404 everywhere) other rows accept', async () => {
    const brokenEdge: FetchLike = async () => ({ status: 404, headers: { ...okHeaders, 'content-type': 'application/json' }, text: async () => '{"message":"Route GET:/api/healthz not found"}' })
    const items = await runHttpPreflight('https://t1.example', brokenEdge)
    expect(items.find((i) => i.name === 'api-404-json')!.verdict.pass, 'the JSON 404 check still passes').toBe(true)
    expect(items.find((i) => i.name === 'api-reachable')!.verdict.pass, 'api-reachable fails').toBe(false)
  })
  it('fails api-reachable when the SPA answers /api (the edge has no rule for it)', async () => {
    const spaEverywhere: FetchLike = async () => ({ status: 200, headers: { ...okHeaders, 'content-type': 'text/html' }, text: async () => '<!doctype html><div id="root"></div>' })
    const items = await runHttpPreflight('https://t1.example', spaEverywhere)
    const row = items.find((i) => i.name === 'api-reachable')!
    expect(row.verdict.pass).toBe(false)
    expect(row.verdict.detail).toContain('SPA')
  })

  // The API sets its own headers, but the document comes from another container.
  it('fails document-security-headers when only the API carries them', async () => {
    const edgeSetsNothing: FetchLike = async (url) => url.includes('/api/')
      ? { status: 200, headers: okHeaders, text: async () => 'ok' }
      : { status: 200, headers: { 'content-type': 'text/html' }, text: async () => '<!doctype html><div id="root"></div>' }
    const items = await runHttpPreflight('https://t1.example', edgeSetsNothing)
    expect(items.find((i) => i.name === 'security-headers')!.verdict.pass, 'API headers present').toBe(true)
    const doc = items.find((i) => i.name === 'document-security-headers')!
    expect(doc.verdict.pass, 'document has no headers').toBe(false)
    expect(doc.verdict.detail).toContain('Strict-Transport-Security')
  })

  it('records a fail (not a crash) when a row errors, and when a header is wrong', async () => {
    const fetchImpl: FetchLike = async (url) => {
      if (url.includes('_missing_')) return { status: 200, headers: { 'content-type': 'text/html' }, text: async () => '<html>' } // wrong: 200 + html
      throw new Error('connection refused')
    }
    const items = await runHttpPreflight('https://t1.example', fetchImpl)
    const { allPass } = formatReport(items)
    expect(allPass).toBe(false)
    expect(items.find((i) => i.name === 'security-headers')!.verdict.detail).toContain('errored')
    expect(items.find((i) => i.name === 'api-404-json')!.verdict.pass).toBe(false)
  })

  // The verdicts are wired into the run.
  const respond = (headers: Record<string, string | string[]>, body = 'ok', status = 200) =>
    ({ status, headers, text: async () => body })

  it('fails the cookie row on a Domain= cookie the operator captured at sign-in', async () => {
    const fetchImpl: FetchLike = async () => respond(okHeaders)
    const items = await runHttpPreflight('https://t1.example', fetchImpl, {
      setCookies: ['wks_session=abc; Domain=.wikistead.example; Path=/; Secure'],
    })
    const row = items.find((i) => i.name === 'cookie-host-only')!
    expect(row.verdict.skipped).toBeFalsy()
    expect(row.verdict.pass).toBe(false)
    expect(row.verdict.detail).toContain('wks_session')
    expect(formatReport(items).allPass).toBe(false)
  })

  it('catches a Domain= cookie set on an unauthenticated response, with no operator input', async () => {
    const fetchImpl: FetchLike = async () => respond({ ...okHeaders, 'set-cookie': ['aff=1; Domain=.wikistead.example; Path=/'] })
    const items = await runHttpPreflight('https://t1.example', fetchImpl)
    const row = items.find((i) => i.name === 'cookie-host-only')!
    // Check `skipped` too: a skipped row also has pass:false.
    expect(row.verdict.skipped).toBeFalsy()
    expect(row.verdict.pass).toBe(false)
    expect(row.verdict.detail).toContain('aff')
  })

  it('probes a hashed asset learned from the served HTML, and fails a short max-age', async () => {
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith('/assets/app-9f2c1.js')) return respond({ ...okHeaders, 'cache-control': 'max-age=60' })
      if (url === 'https://t1.example/') return respond(okHeaders, '<html><script src="/assets/app-9f2c1.js"></script></html>')
      return respond(okHeaders)
    }
    const items = await runHttpPreflight('https://t1.example', fetchImpl)
    const row = items.find((i) => i.name === 'assets-long-cache')!
    expect(row.verdict.skipped).toBeFalsy()
    expect(row.verdict.pass).toBe(false)
    expect(row.verdict.detail).toContain('not long-cached')
  })

  it('fails the noindex row when the named public page carries no noindex signal', async () => {
    const fetchImpl: FetchLike = async (url) =>
      url.includes('/p/') ? respond(okHeaders, '<html><head><title>public</title></head></html>') : respond(okHeaders)
    const items = await runHttpPreflight('https://t1.example', fetchImpl, { publicPageUrl: 'https://t1.example/p/abc' })
    const row = items.find((i) => i.name === 'public-page-noindex')!
    expect(row.verdict.skipped).toBeFalsy()
    expect(row.verdict.pass).toBe(false)
  })

  it('passes the noindex row on the X-Robots-Tag header', async () => {
    const fetchImpl: FetchLike = async (url) =>
      url.includes('/p/') ? respond({ ...okHeaders, 'X-Robots-Tag': 'noindex' }, '<html></html>') : respond(okHeaders)
    const items = await runHttpPreflight('https://t1.example', fetchImpl, { publicPageUrl: 'https://t1.example/p/abc' })
    expect(items.find((i) => i.name === 'public-page-noindex')!.verdict.pass).toBe(true)
  })
})

describe('formatReport (a skipped row is not a pass)', () => {
  it('keeps allPass true but counts the skip, and prints SKIP', () => {
    const r = formatReport([
      { name: 'a', verdict: { pass: true, detail: 'ok' } },
      { name: 'b', verdict: { pass: false, skipped: true, detail: 'not observed' } },
    ])
    expect(r.allPass).toBe(true)
    expect(r.skipped).toBe(1)
    expect(r.text).toContain('SKIP')
    expect(r.text).not.toContain('FAIL')
  })
  it('reports a real failure as FAIL', () => {
    const r = formatReport([{ name: 'a', verdict: { pass: false, detail: 'bad' } }])
    expect(r.allPass).toBe(false)
    expect(r.skipped).toBe(0)
  })
})

describe('setCookiesFrom / firstAssetPath', () => {
  it('reads repeated Set-Cookie as a list (a joined pair would misattribute Domain=)', () => {
    expect(setCookiesFrom({ 'Set-Cookie': ['a=1; Path=/', 'b=2; Domain=.x.example'] })).toHaveLength(2)
    expect(cookieHostOnlyVerdict(setCookiesFrom({ 'set-cookie': ['a=1; Path=/', 'b=2; Domain=.x.example'] })).detail).toContain('b')
    expect(setCookiesFrom({ 'content-type': 'text/html' })).toEqual([])
  })
  it('finds the first hashed asset in the document', () => {
    expect(firstAssetPath('<link rel="stylesheet" href="/assets/index-a1b2.css"><script src="/assets/x.js">')).toBe('/assets/index-a1b2.css')
    expect(firstAssetPath('<html>no assets</html>')).toBeUndefined()
  })
})

// Cloudflare edge checks, run against a fake edge broken one setting at a time.
describe('pure edge verdicts', () => {
  it('edgeBypassVerdict passes BYPASS and DYNAMIC and fails a cached status or no header', () => {
    for (const ok of ['BYPASS', 'DYNAMIC', 'bypass']) expect(edgeBypassVerdict({ 'cf-cache-status': ok }).pass, ok).toBe(true)
    for (const bad of ['HIT', 'MISS', 'EXPIRED', 'STALE', 'REVALIDATED', 'UPDATING']) expect(edgeBypassVerdict({ 'cf-cache-status': bad }).pass, bad).toBe(false)
    const none = edgeBypassVerdict({})
    expect(none.pass).toBe(false)
    expect(none.detail).toContain('did not come through Cloudflare')
  })
  it('edgeAssetsCachedVerdict passes only a HIT on the second request', () => {
    expect(edgeAssetsCachedVerdict({ 'cf-cache-status': 'HIT' }).pass).toBe(true)
    for (const bad of ['MISS', 'BYPASS', 'DYNAMIC', 'EXPIRED']) expect(edgeAssetsCachedVerdict({ 'cf-cache-status': bad }).pass, bad).toBe(false)
    expect(edgeAssetsCachedVerdict({}).pass).toBe(false)
  })
  it('edgeNoInjectionVerdict passes a clean shell and names each Cloudflare rewrite', () => {
    expect(edgeNoInjectionVerdict('<!doctype html><script type="module" src="/assets/a.js"></script><div id="root"></div>').pass).toBe(true)
    const rocket = edgeNoInjectionVerdict('<script src="/cdn-cgi/scripts/7d0fa10a/cloudflare-static/rocket-loader.min.js" data-cf-settings="abc-|49" defer></script>')
    expect(rocket.pass).toBe(false)
    expect(rocket.detail).toContain('rocket-loader')
    expect(edgeNoInjectionVerdict('<script type="0123456789abcdef-text/javascript" src="/x.js"></script>').pass).toBe(false)
    expect(edgeNoInjectionVerdict('<a href="/cdn-cgi/l/email-protection#ab12">[email&#160;protected]</a>').pass).toBe(false)
  })
  it('edgeNotChallengedVerdict passes any answer from the origin and fails a challenge', () => {
    for (const status of [200, 400, 401, 405, 503]) expect(edgeNotChallengedVerdict('/mcp', { status, headers: {}, body: '{}' }).pass, String(status)).toBe(true)
    expect(edgeNotChallengedVerdict('/mcp', { status: 403, headers: { 'cf-mitigated': 'challenge' }, body: '' }).pass).toBe(false)
    expect(edgeNotChallengedVerdict('/mcp', { status: 403, headers: {}, body: '<title>Just a moment...</title>' }).pass).toBe(false)
    // A plain origin 403 is not an edge challenge.
    expect(edgeNotChallengedVerdict('/mcp', { status: 403, headers: {}, body: '{"error":"forbidden"}' }).pass).toBe(true)
  })
})

describe('orchestrates the edge rows against a fake edge with one broken setting at a time', () => {
  type Faults = { cacheEverything?: boolean; bypassAssets?: boolean; rocketLoader?: boolean; botFight?: boolean; noCloudflare?: boolean }
  const base = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'strict-transport-security': 'max-age=31536000; includeSubDomains' }
  const MACHINE_ROUTES = [
    '/mcp',
  ]
  const MACHINE_ROWS = [
    'edge-machine-mcp',
  ]
  function edge(f: Faults = {}): { fetchImpl: FetchLike; seen: string[] } {
    const assetHits = new Map<string, number>()
    const seen: string[] = []
    const fetchImpl: FetchLike = async (url, init) => {
      const path = url.replace('https://t1.example', '')
      seen.push(`${init?.method ?? 'GET'} ${path}`)
      const cf = (status: string): Record<string, string> => (f.noCloudflare ? {} : { 'cf-cache-status': status })
      if (MACHINE_ROUTES.includes(path)) {
        return f.botFight
          ? { status: 403, headers: { 'cf-mitigated': 'challenge', 'content-type': 'text/html' }, text: async () => '<title>Just a moment...</title>' }
          : { status: path === '/mcp' ? 401 : 400, headers: { 'content-type': 'application/json' }, text: async () => '{}' }
      }
      if (path.startsWith('/assets/')) {
        const n = (assetHits.get(path) ?? 0) + 1
        assetHits.set(path, n)
        return { status: 200, headers: { ...cf(f.bypassAssets ? 'BYPASS' : n > 1 ? 'HIT' : 'MISS'), 'cache-control': 'public, max-age=31536000, immutable' }, text: async () => '' }
      }
      if (path === '/') {
        const html = f.rocketLoader
          ? '<script src="/cdn-cgi/scripts/x/rocket-loader.min.js"></script><script src="/assets/index-abc123.js"></script>'
          : '<!doctype html><script type="module" src="/assets/index-abc123.js"></script><div id="root"></div>'
        return { status: 200, headers: { ...base, ...cf(f.cacheEverything ? 'HIT' : 'BYPASS'), 'cache-control': 'no-cache' }, text: async () => html }
      }
      if (path.includes('_missing_')) return { status: 404, headers: { 'content-type': 'application/json' }, text: async () => '{}' }
      return { status: 200, headers: { ...base, ...cf(f.cacheEverything && path.endsWith('.css') ? 'HIT' : 'BYPASS'), 'cache-control': 'no-store', 'content-type': 'application/json' }, text: async () => '{"ok":true}' }
    }
    return { fetchImpl, seen }
  }
  const edgeRows = (items: Awaited<ReturnType<typeof runHttpPreflight>>) => items.filter((i) => i.name.startsWith('edge-'))
  const failing = (items: Awaited<ReturnType<typeof runHttpPreflight>>) => edgeRows(items).filter((i) => !i.verdict.skipped && !i.verdict.pass).map((i) => i.name)

  it('a good edge passes every edge row, with real probe requests', async () => {
    const { fetchImpl, seen } = edge()
    const items = await runHttpPreflight('https://t1.example', fetchImpl, { cloudflare: true })
    expect(edgeRows(items).map((i) => i.name)).toEqual(['edge-bypass-api', 'edge-bypass-document', 'edge-bypass-extension', 'edge-assets-cached', 'edge-no-injection', ...MACHINE_ROWS])
    expect(failing(items)).toEqual([])
    expect(seen).toContain('POST /mcp')
    expect(seen).toContain('GET /api/healthz/probe.css')
  })

  it('without --cloudflare no edge row runs', async () => {
    const items = await runHttpPreflight('https://t1.example', edge().fetchImpl)
    expect(edgeRows(items)).toEqual([])
  })

  it('each dashboard setting, broken alone, fails exactly its own rows', async () => {
    const cases: Array<[string, Faults, string[]]> = [
      ['the cache rule is missing (the edge caches extension-shaped dynamic routes)', { cacheEverything: true }, ['edge-bypass-document', 'edge-bypass-extension']],
      ['the bypass rule swallows /assets/*', { bypassAssets: true }, ['edge-assets-cached']],
      ['Rocket Loader is on', { rocketLoader: true }, ['edge-no-injection']],
      ['Bot Fight Mode challenges machine callers', { botFight: true }, MACHINE_ROWS],
      ['the deployment is not behind Cloudflare at all (unmeasured is a FAIL, not a skip)', { noCloudflare: true }, ['edge-bypass-api', 'edge-bypass-document', 'edge-bypass-extension', 'edge-assets-cached']],
    ]
    for (const [what, faults, expected] of cases) {
      const items = await runHttpPreflight('https://t1.example', edge(faults).fetchImpl, { cloudflare: true })
      expect(failing(items), what).toEqual(expected)
    }
  })
})

