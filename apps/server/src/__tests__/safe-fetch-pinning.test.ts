// DNS rebinding must not swap in a private address on a second lookup. node:https is replaced by a shim
// over node:http to a local server, so only TLS and public routing are simulated.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, request as realHttpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

const shim = vi.hoisted(() => ({ port: 0, lookups: [] as string[], requests: [] as Array<{ host: string; path: string; headers: Record<string, unknown> }> }))

vi.mock('node:https', () => ({
  request: (url: URL, options: { method?: string; headers?: Record<string, string>; lookup?: (h: string, o: unknown, cb: (...a: unknown[]) => void) => void }, cb: (res: unknown) => void) => {
    shim.requests.push({ host: url.hostname, path: url.pathname + url.search, headers: { ...(options.headers ?? {}) } })
    if (typeof options.lookup !== 'function') throw new Error('safeFetch opened a socket without a pinned lookup')
    options.lookup(url.hostname, {}, (err: unknown, address: unknown) => {
      if (err) throw err
      shim.lookups.push(String(address))
    })
    return realHttpRequest(
      { host: '127.0.0.1', port: shim.port, path: url.pathname + url.search, method: options.method, headers: { ...(options.headers ?? {}), host: url.host } },
      cb as never,
    )
  },
}))

// Setup files already load safe-fetch before this mock is registered, so reset the module cache and
// import a fresh copy.
vi.resetModules()
const { safeFetch, SAFE_FETCH_HEADERS } = await import('../safe-fetch.js')

let server: Server
const received: Array<Record<string, unknown>> = []
let handler: (path: string) => { status: number; headers?: Record<string, string>; body?: string } = () => ({ status: 200, body: 'ok' })

beforeAll(async () => {
  server = createServer((req, res) => {
    received.push({ ...req.headers })
    const r = handler(req.url ?? '/')
    res.writeHead(r.status, r.headers ?? {})
    res.end(r.body ?? '')
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  shim.port = (server.address() as AddressInfo).port
})
afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()))
})

let fetchCalls: unknown[]
beforeEach(() => {
  shim.lookups.length = 0
  shim.requests.length = 0
  received.length = 0
  handler = () => ({ status: 200, headers: { 'content-type': 'text/html' }, body: '<p>hello</p>' })
  fetchCalls = []
  // A bare global fetch would be unpinned and must never be used.
  vi.stubGlobal('fetch', (...a: unknown[]) => { fetchCalls.push(a); return Promise.reject(new Error('unpinned global fetch was used')) })
})

// public on the first lookup, private after that (DNS rebinding).
function rebindingResolver(publicIp: string, privateIp: string) {
  let calls = 0
  const resolve = async () => (calls++ === 0 ? [publicIp] : [privateIp])
  return { resolve, count: () => calls }
}

describe('safeFetch connects to the validated IP (DNS rebinding)', () => {
  it('looks up once and connects to the validated public IP', async () => {
    const r = rebindingResolver('93.184.216.34', '169.254.169.254')
    const res = await safeFetch('https://rebind.example/embed?x=1', { resolve: r.resolve })
    expect(fetchCalls).toEqual([])
    expect(r.count()).toBe(1)
    expect(shim.lookups).toEqual(['93.184.216.34'])
    expect(shim.requests).toEqual([{ host: 'rebind.example', path: '/embed?x=1', headers: { ...SAFE_FETCH_HEADERS } }]) // original hostname kept for SNI/Host
    // Sent headers: a UA, an accept, identity encoding, and no credentials.
    expect(received[0]).toMatchObject({ host: 'rebind.example', 'user-agent': SAFE_FETCH_HEADERS['user-agent'], accept: SAFE_FETCH_HEADERS.accept, 'accept-encoding': 'identity' })
    expect(received[0]).not.toHaveProperty('authorization')
    expect(received[0]).not.toHaveProperty('cookie')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html')
    expect(await res.text()).toBe('<p>hello</p>')
  })

  it('refuses a host that resolves to a private address before connecting', async () => {
    await expect(safeFetch('https://evil.example/', { resolve: async () => ['10.0.0.1'] })).rejects.toMatchObject({ code: 'ssrf_blocked' })
    await expect(safeFetch('https://evil.example/', { resolve: async () => ['64:ff9b::a9fe:a9fe'] })).rejects.toMatchObject({ code: 'ssrf_blocked' })
    expect(shim.requests).toEqual([])
    expect(fetchCalls).toEqual([])
  })

  it('refuses a redirect instead of following it to an unvalidated host', async () => {
    handler = (path) => (path === '/start' ? { status: 302, headers: { location: 'https://internal.example/secret' } } : { status: 200, body: 'followed' })
    await expect(safeFetch('https://public.example/start', { resolve: async () => ['93.184.216.34'] })).rejects.toMatchObject({ code: 'redirect_blocked' })
    expect(shim.requests.map((q) => q.path)).toEqual(['/start']) // the 302 was not followed
  })

  it('returns an empty Response for an upstream 204', async () => {
    handler = () => ({ status: 204 })
    const res = await safeFetch('https://public.example/', { resolve: async () => ['93.184.216.34'] })
    expect(res.status).toBe(204)
    expect(await res.text()).toBe('')
  })

  it('caps the body it will stream', async () => {
    handler = () => ({ status: 200, headers: { 'content-type': 'text/plain' }, body: 'x'.repeat(4096) })
    const res = await safeFetch('https://public.example/', { resolve: async () => ['93.184.216.34'], maxBytes: 1024 })
    await expect(res.text()).rejects.toMatchObject({ code: 'body_too_large' })
  })

  // After the cap trips, res.destroy() still emits 'end'/'close', and a second controller.close() would
  // throw inside a socket callback and crash the server. A short fixed-length body with a small cap
  // triggers that ordering.
  it('raises no uncaughtException when the byte cap is hit', async () => {
    const uncaught: unknown[] = []
    const onUncaught = (e: unknown) => { uncaught.push(e) }
    process.on('uncaughtException', onUncaught)
    try {
      for (let i = 0; i < 5; i++) {
        handler = () => ({ status: 200, headers: { 'content-type': 'text/plain', 'content-length': '64' }, body: 'y'.repeat(64) })
        const res = await safeFetch('https://public.example/', { resolve: async () => ['93.184.216.34'], maxBytes: 8 })
        await expect(res.text()).rejects.toMatchObject({ code: 'body_too_large' })
      }
      await new Promise((done) => setTimeout(done, 100)) // let any late 'end'/'close' land
    } finally {
      process.off('uncaughtException', onUncaught)
    }
    expect(uncaught).toEqual([])
  })

  it('refuses a compressed response', async () => {
    handler = () => ({ status: 200, headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' }, body: 'not really gzip' })
    await expect(safeFetch('https://public.example/', { resolve: async () => ['93.184.216.34'] })).rejects.toMatchObject({ code: 'encoding_refused' })
  })
})
