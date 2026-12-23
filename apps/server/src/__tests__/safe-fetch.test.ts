import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type Server, type RequestListener } from 'node:http'
import { isBlockedIp, assertSafeUrl, resolveGuarded, pinnedLookup, readCapped, guardedFetch, resolveCustomEndpoint, streamingCustomEndpointFetch } from '../safe-fetch.js'

async function* fromChunks(chunks: string[]): AsyncIterable<Uint8Array> {
  for (const c of chunks) yield new TextEncoder().encode(c)
}

describe('isBlockedIp (SSRF)', () => {
  it('blocks private / loopback / link-local / metadata / CGNAT', () => {
    for (const ip of ['10.0.0.1', '127.0.0.1', '192.168.1.1', '172.16.5.5', '172.31.255.255', '169.254.169.254', '100.64.0.1', '0.0.0.0']) {
      expect(isBlockedIp(ip), ip).toBe(true)
    }
  })
  it('blocks IPv6 loopback / ULA / link-local / IPv4-mapped-private', () => {
    for (const ip of ['::1', 'fc00::1', 'fd12::34', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1']) {
      expect(isBlockedIp(ip), ip).toBe(true)
    }
  })
  it('allows public addresses', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '93.184.216.34', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
      expect(isBlockedIp(ip), ip).toBe(false)
    }
  })
  // One case per range (an address inside and the nearest outside), so a missing branch fails by name.
  const v4Ranges: Array<[string, string[], string[]]> = [
    ['benchmarking 198.18.0.0/15', ['198.18.0.1', '198.19.255.255'], ['198.17.255.255', '198.20.0.0']],
    ['multicast 224.0.0.0/4', ['224.0.0.1', '239.255.255.250'], ['223.255.255.255']],
    ['reserved 240.0.0.0/4 incl. broadcast', ['240.0.0.1', '255.255.255.255'], []],
    ['CGNAT 100.64.0.0/10', ['100.64.0.0', '100.127.255.255'], ['100.63.255.255', '100.128.0.0']],
    ['IETF assignments 192.0.0.0/24', ['192.0.0.8'], ['192.0.1.1']],
    ['documentation TEST-NET-1/2/3', ['192.0.2.1', '198.51.100.1', '203.0.113.1'], ['203.0.114.1']],
    ['6to4 relay anycast 192.88.99.0/24', ['192.88.99.1'], ['192.88.98.1']],
  ]
  for (const [name, inside, outside] of v4Ranges) {
    it(`blocks IPv4 ${name}`, () => {
      for (const ip of inside) expect(isBlockedIp(ip), ip).toBe(true)
      for (const ip of outside) expect(isBlockedIp(ip), ip).toBe(false)
    })
  }
  const v6Ranges: Array<[string, string[], string[]]> = [
    ['NAT64 64:ff9b::/96 (embedded v4 re-checked)', ['64:ff9b::10.0.0.1', '64:ff9b::a9fe:a9fe', '64:ff9b::7f00:1'], ['64:ff9b::8.8.8.8']],
    ['local-use NAT64 64:ff9b:1::/48', ['64:ff9b:1::808:808', '64:ff9b:1:ffff::1'], []],
    ['6to4 2002::/16 (embedded v4 re-checked)', ['2002:a00:1::1', '2002:7f00:1::', '2002:a9fe:a9fe::1'], ['2002:808:808::1']],
    ['IPv4-mapped in hex form', ['::ffff:7f00:1', '::ffff:a9fe:a9fe', '0:0:0:0:0:ffff:10.0.0.1'], ['::ffff:808:808']],
    ['IPv4-compatible ::/96 (deprecated)', ['::127.0.0.1', '::10.0.0.1', '::8.8.8.8', '::7f00:1'], []],
    ['IPv4-translated ::ffff:0:0:0/96', ['::ffff:0:127.0.0.1', '::ffff:0:a00:1'], ['::ffff:0:808:808']],
    ['Teredo 2001::/32', ['2001::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2'], ['2001:4860:4860::8888']],
    ['documentation 2001:db8::/32', ['2001:db8::1'], []],
    ['discard-only 100::/64', ['100::1'], []],
    ['site-local fec0::/10 and multicast ff00::/8', ['fec0::1', 'ff02::1', 'ff05::1:3'], []],
    ['unspecified / loopback in expanded form, zone suffix', ['0:0:0:0:0:0:0:0', '0:0:0:0:0:0:0:1', 'fe80::1%eth0'], []],
  ]
  for (const [name, inside, outside] of v6Ranges) {
    it(`blocks IPv6 ${name}`, () => {
      for (const ip of inside) expect(isBlockedIp(ip), ip).toBe(true)
      for (const ip of outside) expect(isBlockedIp(ip), ip).toBe(false)
    })
  }
  it('blocks a string that is not an IP literal', () => {
    for (const s of ['', 'localhost', '1.2.3', '1.2.3.256', '::ffff:1.2.3.999', '1:2:3:4:5:6:7:8:9', '1::2::3', 'gggg::1']) {
      expect(isBlockedIp(s), s).toBe(true)
    }
  })
})

describe('assertSafeUrl (SSRF)', () => {
  const resolve = (ips: string[]) => async () => ips
  it('rejects non-https (no http/file/gopher SSRF)', async () => {
    await expect(assertSafeUrl('http://example.com', { resolve: resolve(['8.8.8.8']) })).rejects.toMatchObject({ code: 'scheme_blocked' })
    await expect(assertSafeUrl('file:///etc/passwd', { resolve: resolve(['8.8.8.8']) })).rejects.toMatchObject({ code: 'scheme_blocked' })
  })
  it('rejects an https host that resolves to a private/metadata IP (the SSRF case)', async () => {
    await expect(assertSafeUrl('https://evil.example', { resolve: resolve(['169.254.169.254']) })).rejects.toMatchObject({ code: 'ssrf_blocked' })
    await expect(assertSafeUrl('https://evil.example', { resolve: resolve(['8.8.8.8', '10.0.0.1']) })).rejects.toMatchObject({ code: 'ssrf_blocked' }) // any private IP blocks
  })
  it('allows https to a public host', async () => {
    const u = await assertSafeUrl('https://kroki.io/plantuml/svg/abc', { resolve: resolve(['93.184.216.34']) })
    expect(u.host).toBe('kroki.io')
  })
  it('rejects a malformed URL and an unresolvable host', async () => {
    await expect(assertSafeUrl('not a url', { resolve: resolve(['8.8.8.8']) })).rejects.toMatchObject({ code: 'invalid_url' })
    await expect(assertSafeUrl('https://nx.example', { resolve: resolve([]) })).rejects.toMatchObject({ code: 'dns_unresolved' })
  })
})

// Tenant OIDC issuer fetches: operator opt-in for private addresses, IP pinning against DNS
// rebinding, and bounded reads.
describe('resolveGuarded', () => {
  const resolve = (ips: string[]) => async () => ips
  it('rejects a private or metadata issuer by default', async () => {
    await expect(resolveGuarded('https://idp.evil', { resolve: resolve(['169.254.169.254']) })).rejects.toMatchObject({ code: 'ssrf_blocked' })
    await expect(resolveGuarded('https://idp.evil', { resolve: resolve(['10.0.0.5']) })).rejects.toMatchObject({ code: 'ssrf_blocked' })
  })
  it('allows a private issuer only when the operator opts in', async () => {
    const { url, ips } = await resolveGuarded('https://keycloak.internal', { resolve: resolve(['10.0.0.5']), allowPrivate: true })
    expect(url.host).toBe('keycloak.internal')
    expect(ips).toEqual(['10.0.0.5']) // returned for pinning
  })
  it('still requires https even with the operator flag (no http/file SSRF)', async () => {
    await expect(resolveGuarded('http://keycloak.internal', { resolve: resolve(['10.0.0.5']), allowPrivate: true })).rejects.toMatchObject({ code: 'scheme_blocked' })
  })
  it('returns the validated IPs so the connection can be pinned to them', async () => {
    const { ips } = await resolveGuarded('https://idp.example', { resolve: resolve(['93.184.216.34']) })
    expect(ips).toEqual(['93.184.216.34'])
  })
})

describe('pinnedLookup', () => {
  it('returns the validated IP without re-resolving the hostname', () => {
    const lookup = pinnedLookup(['93.184.216.34'])
    let got: unknown
    // The lookup ignores the hostname, so a rebinding attacker cannot redirect the socket.
    lookup('attacker-rebinds-to-127.0.0.1.example', undefined, (...a: unknown[]) => { got = a })
    expect(got).toEqual([null, '93.184.216.34', 4])
  })
  it('supports the all:true form (and infers IPv6 family)', () => {
    const lookup = pinnedLookup(['2606:4700:4700::1111'])
    let got: unknown
    lookup('idp.example', { all: true }, (...a: unknown[]) => { got = a })
    expect(got).toEqual([null, [{ address: '2606:4700:4700::1111', family: 6 }]])
  })
})

// guardedFetch is the openid-client `customFetch` hook that applies the same guard to JWKS and token
// fetches, since a public discovery document could point those at an internal address. A blocked
// target is rejected before any socket opens.
describe('guardedFetch', () => {
  const resolve = (ips: string[]) => async () => ips
  it('refuses a jwks_uri or token_endpoint that resolves to an internal IP', async () => {
    const f = guardedFetch({ resolve: resolve(['169.254.169.254']) })
    await expect(f('https://idp.example/jwks')).rejects.toMatchObject({ code: 'ssrf_blocked' })
    const f2 = guardedFetch({ resolve: resolve(['10.0.0.9']) })
    await expect(f2('https://idp.example/token', { method: 'POST', body: 'grant_type=authorization_code' })).rejects.toMatchObject({ code: 'ssrf_blocked' })
  })
  it('refuses a non-https jwks_uri', async () => {
    const f = guardedFetch({ resolve: resolve(['8.8.8.8']) })
    await expect(f('http://idp.example/jwks')).rejects.toMatchObject({ code: 'scheme_blocked' })
  })
  it('allows a private jwks or token target only when the operator opts in', async () => {
    // A self-hosted IdP needs the flag to cover key fetches too. An already-aborted signal shows the
    // guard passed: it runs first and would throw ssrf_blocked, so 'aborted' means it was accepted.
    const aborted = AbortSignal.abort()
    const f = guardedFetch({ resolve: resolve(['10.0.0.5']), allowPrivate: true })
    await expect(f('https://keycloak.internal/jwks', { signal: aborted })).rejects.toMatchObject({ code: 'aborted' })
    // Without the flag the guard refuses before the abort is considered.
    const g = guardedFetch({ resolve: resolve(['10.0.0.5']) })
    await expect(g('https://keycloak.internal/jwks', { signal: aborted })).rejects.toMatchObject({ code: 'ssrf_blocked' })
  })
})

describe('readCapped', () => {
  it('returns the body when under the cap', async () => {
    expect(await readCapped(fromChunks(['{"ok":', 'true}']), 1024)).toBe('{"ok":true}')
  })
  it('rejects a body past the cap', async () => {
    await expect(readCapped(fromChunks(['x'.repeat(200), 'y'.repeat(200)]), 256)).rejects.toMatchObject({ code: 'body_too_large' })
  })
})

// resolveCustomEndpoint for `openai-compatible`: https delegates to resolveGuarded. http is refused
// unless allowPrivate, and then any address is allowed, as with https.
describe('resolveCustomEndpoint', () => {
  const resolve = (ips: string[]) => async () => ips
  it('https delegates to resolveGuarded and needs no flag for a public address', async () => {
    const { url, ips } = await resolveCustomEndpoint('https://api.example.com/v1', { resolve: resolve(['93.184.216.34']) })
    expect(url.host).toBe('api.example.com')
    expect(ips).toEqual(['93.184.216.34'])
  })
  it('https to a private address still requires allowPrivate', async () => {
    await expect(resolveCustomEndpoint('https://internal.example', { resolve: resolve(['10.0.0.5']) })).rejects.toMatchObject({ code: 'ssrf_blocked' })
    const { ips } = await resolveCustomEndpoint('https://internal.example', { resolve: resolve(['10.0.0.5']), allowPrivate: true })
    expect(ips).toEqual(['10.0.0.5'])
  })
  it('http to a private address is refused without the flag', async () => {
    await expect(resolveCustomEndpoint('http://localhost:11434', { resolve: resolve(['127.0.0.1']) })).rejects.toMatchObject({ code: 'scheme_blocked' })
  })
  it('allowPrivate permits http to a private address, which is Ollama\'s default', async () => {
    const { url, ips } = await resolveCustomEndpoint('http://localhost:11434/v1', { resolve: resolve(['127.0.0.1']), allowPrivate: true })
    expect(url.host).toBe('localhost:11434')
    expect(ips).toEqual(['127.0.0.1'])
  })
  it('allowPrivate also permits http to a public address', async () => {
    // The operator flag already gates the provider, so no address check remains.
    const { ips } = await resolveCustomEndpoint('http://plain-http-host.example', { resolve: resolve(['93.184.216.34']), allowPrivate: true })
    expect(ips).toEqual(['93.184.216.34'])
  })
  it('rejects a malformed URL and an unresolvable host, same codes as resolveGuarded', async () => {
    await expect(resolveCustomEndpoint('not a url', { resolve: resolve(['8.8.8.8']) })).rejects.toMatchObject({ code: 'invalid_url' })
    await expect(resolveCustomEndpoint('http://nx.example', { resolve: resolve([]), allowPrivate: true })).rejects.toMatchObject({ code: 'dns_unresolved' })
  })
})

// streamingCustomEndpointFetch, the `openai-compatible` fetcher, tested against real node:http servers
// on 127.0.0.1 because it enforces time and byte limits.
describe('streamingCustomEndpointFetch', () => {
  let server: Server | undefined
  afterEach(() => { server?.close(); server = undefined })

  function listen(handler: RequestListener): Promise<number> {
    return new Promise((resolvePort) => {
      server = createServer(handler)
      server.listen(0, '127.0.0.1', () => resolvePort((server!.address() as { port: number }).port))
    })
  }
  const localResolve = async () => ['127.0.0.1']
  const fetcher = (opts: { timeoutMs: number; maxBytes: number }) =>
    streamingCustomEndpointFetch({ allowPrivate: true, resolve: localResolve, ...opts })

  it('streams a normal response intact', async () => {
    const port = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('hello ')
      res.end('world')
    })
    const res = await fetcher({ timeoutMs: 5000, maxBytes: 1024 })(`http://127.0.0.1:${port}/`)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('hello world')
  })

  it('delivers chunks as they arrive rather than buffering', async () => {
    const port = await listen(async (_req, res) => {
      res.writeHead(200)
      res.write('a')
      await new Promise((r) => setTimeout(r, 120))
      res.write('b')
      await new Promise((r) => setTimeout(r, 120))
      res.end('c')
    })
    const res = await fetcher({ timeoutMs: 5000, maxBytes: 1024 })(`http://127.0.0.1:${port}/`)
    const reader = res.body!.getReader()
    const timings: number[] = []
    const start = Date.now()
    for (;;) {
      const { done } = await reader.read()
      if (done) break
      timings.push(Date.now() - start)
    }
    expect(timings.length).toBe(3) // 'a', 'b', 'c' as three separate chunks
    // Buffering would deliver everything at ~240ms. Streaming delivers the first chunk almost at once.
    expect(timings[0]).toBeLessThan(80)
  })

  it('destroys the socket at the deadline when headers never arrive', async () => {
    const port = await listen(() => { /* never responds */ })
    const started = Date.now()
    await expect(fetcher({ timeoutMs: 100, maxBytes: 1024 })(`http://127.0.0.1:${port}/`))
      .rejects.toMatchObject({ code: 'deadline_exceeded' })
    expect(Date.now() - started).toBeLessThan(2000) // near timeoutMs
  })

  it('bare fetch without a deadline hangs past timeoutMs', async () => {
    // The same scenario with a plain AbortController and no deadline does not reject. Aborted at the end
    // so the test finishes.
    const port = await listen(() => { /* never responds */ })
    const ctrl = new AbortController()
    let settled = false
    const p = fetch(`http://127.0.0.1:${port}/`, { signal: ctrl.signal }).then(() => { settled = true }, () => { settled = true })
    await new Promise((r) => setTimeout(r, 300))
    expect(settled).toBe(false) // still pending well past timeoutMs
    ctrl.abort()
    await p
    server?.close()
  })

  it('destroys the socket at the deadline when the body stalls', async () => {
    let destroyed = false
    const port = await listen((_req, res) => {
      res.socket?.once('close', () => { destroyed = true })
      res.writeHead(200)
      res.write('partial') // headers and some body, then nothing
    })
    const res = await fetcher({ timeoutMs: 150, maxBytes: 1024 })(`http://127.0.0.1:${port}/`)
    // Headers arrived, so the deadline ends the stream and the consumer sees a connection reset.
    const reader = res.body!.getReader()
    await expect((async () => { for (;;) { const { done } = await reader.read(); if (done) break } })()).rejects.toBeTruthy()
    await new Promise((r) => setTimeout(r, 50))
    expect(destroyed).toBe(true)
  })

  it('enforces a byte cap independently of the deadline', async () => {
    let destroyed = false
    const port = await listen((_req, res) => {
      res.socket?.once('close', () => { destroyed = true })
      res.writeHead(200)
      const iv = setInterval(() => { if (!res.destroyed) res.write('x'.repeat(1024)) }, 5)
      res.on('close', () => clearInterval(iv))
    })
    const res = await fetcher({ timeoutMs: 60_000, maxBytes: 4096 })(`http://127.0.0.1:${port}/`)
    const reader = res.body!.getReader()
    await expect((async () => { for (;;) { const { done } = await reader.read(); if (done) break } })())
      .rejects.toMatchObject({ code: 'body_too_large' })
    await new Promise((r) => setTimeout(r, 50))
    expect(destroyed).toBe(true) // the byte-cap error also destroys the socket
  })

  it('bare fetch without a byte cap keeps reading', async () => {
    const port = await listen((_req, res) => {
      res.writeHead(200)
      const iv = setInterval(() => { if (!res.destroyed) res.write('x'.repeat(1024)) }, 5)
      res.on('close', () => clearInterval(iv))
    })
    // Read well past the 4096-byte cap used above.
    const res = await fetch(`http://127.0.0.1:${port}/`)
    const reader = res.body!.getReader()
    let total = 0
    const deadline = Date.now() + 100
    while (Date.now() < deadline) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
    }
    await reader.cancel()
    server?.close()
    expect(total).toBeGreaterThan(4096) // past the cap
  })

  it('keeps multi-value response headers such as two Set-Cookie values', async () => {
    const port = await listen((_req, res) => {
      res.setHeader('set-cookie', ['a=1', 'b=2'])
      res.writeHead(200)
      res.end('ok')
    })
    const res = await fetcher({ timeoutMs: 5000, maxBytes: 1024 })(`http://127.0.0.1:${port}/`)
    expect(res.headers.getSetCookie()).toEqual(expect.arrayContaining(['a=1', 'b=2']))
  })

  it('refuses a private target without allowPrivate, before any socket is opened', async () => {
    const port = await listen(() => { throw new Error('should never be called') })
    await expect(
      streamingCustomEndpointFetch({ allowPrivate: false, resolve: localResolve, timeoutMs: 1000, maxBytes: 1024 })(`http://127.0.0.1:${port}/`),
    ).rejects.toMatchObject({ code: 'scheme_blocked' })
  })
})
