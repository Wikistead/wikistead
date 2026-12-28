// `trustProxy: true` would make `req.ip` client-written and let anyone bypass per-IP limits.
import { describe, it, expect, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../app.js'
import { pool } from '../db/pool.js'
import { parseTrustProxy, type TrustProxySetting } from '../trust-proxy.js'

const apps: FastifyInstance[] = []
async function appWith(trustProxy: TrustProxySetting): Promise<FastifyInstance> {
  const app = await buildApp({ trustProxy })
  // A route that reports the server's view of the caller, registered before `ready()`.
  app.get('/__probe-proxy', async (req) => ({ ip: req.ip, protocol: req.protocol }))
  await app.ready()
  apps.push(app)
  return app
}
afterAll(async () => {
  for (const a of apps) await a.close()
  await pool.end()
})

const PROXY = '10.1.2.3' // the trusted reverse proxy's own address (a private one)
const CLIENT = '203.0.113.7' // the real client, as the trusted proxy saw it
const FORGED = '6.6.6.6' // what an attacker writes into X-Forwarded-For

const probe = async (app: FastifyInstance, socket: string, headers: Record<string, string> = {}): Promise<{ ip: string; protocol: string }> => {
  const res = await app.inject({ method: 'GET', url: '/__probe-proxy', headers: { host: 'dev.localhost', authorization: 'Bearer dev-token', ...headers }, remoteAddress: socket })
  if (res.statusCode !== 200) throw new Error(`probe answered ${res.statusCode}: ${res.body}`)
  return res.json() as { ip: string; protocol: string }
}
const ipSeenBy = async (app: FastifyInstance, socket: string, xff?: string): Promise<string> => (await probe(app, socket, xff ? { 'x-forwarded-for': xff } : {})).ip

describe('X-Forwarded-For from trusted proxies only', () => {
  it('ignores a forged X-Forwarded-For by default', async () => {
    const app = await appWith(parseTrustProxy(undefined))
    expect(await ipSeenBy(app, '198.51.100.9', FORGED)).toBe('198.51.100.9')
    expect(await ipSeenBy(app, '198.51.100.9', `${FORGED}, ${CLIENT}`)).toBe('198.51.100.9')
  })

  it('uses the entry the trusted proxy appended and ignores forged ones', async () => {
    const app = await appWith(['10.0.0.0/8'])
    // The client sent XFF "6.6.6.6" and the trusted proxy appended what it saw: "6.6.6.6, 203.0.113.7".
    expect(await ipSeenBy(app, PROXY, `${FORGED}, ${CLIENT}`)).toBe(CLIENT)
    // Same result without a forged prefix.
    expect(await ipSeenBy(app, PROXY, CLIENT)).toBe(CLIENT)
  })

  it('ignores the header from an untrusted peer', async () => {
    const app = await appWith(['10.0.0.0/8'])
    expect(await ipSeenBy(app, '198.51.100.9', CLIENT)).toBe('198.51.100.9')
  })

  it('trusts exactly the configured hop count', async () => {
    const one = await appWith(parseTrustProxy('1'))
    expect(await ipSeenBy(one, PROXY, `${FORGED}, ${CLIENT}`)).toBe(CLIENT)
    // Two hops would trust the forged entry too, so the count must match the real number of proxies.
    const two = await appWith(parseTrustProxy('2'))
    expect(await ipSeenBy(two, PROXY, `${FORGED}, ${CLIENT}`)).toBe(FORGED)
  })

  // Behind a TLS-terminating proxy the protocol must come through as https, but only from a trusted proxy.
  it('honours X-Forwarded-Proto only from a trusted proxy', async () => {
    const named = await appWith(['10.0.0.0/8'])
    expect((await probe(named, PROXY, { 'x-forwarded-proto': 'https' })).protocol).toBe('https')
    expect((await probe(named, '198.51.100.9', { 'x-forwarded-proto': 'https' })).protocol).toBe('http')
    const none = await appWith(parseTrustProxy(undefined))
    expect((await probe(none, PROXY, { 'x-forwarded-proto': 'https' })).protocol).toBe('http')
  })

  // buildApp() with no options must read TRUST_PROXY, and trust nobody when it is unset.
  it('reads TRUST_PROXY from the environment and trusts nobody when unset', async () => {
    const before = process.env.TRUST_PROXY
    try {
      delete process.env.TRUST_PROXY
      const unset = await buildApp()
      unset.get('/__probe-proxy', async (req) => ({ ip: req.ip, protocol: req.protocol }))
      await unset.ready(); apps.push(unset)
      expect(await ipSeenBy(unset, PROXY, `${FORGED}, ${CLIENT}`)).toBe(PROXY)

      process.env.TRUST_PROXY = '10.0.0.0/8'
      const set = await buildApp()
      set.get('/__probe-proxy', async (req) => ({ ip: req.ip, protocol: req.protocol }))
      await set.ready(); apps.push(set)
      expect(await ipSeenBy(set, PROXY, `${FORGED}, ${CLIENT}`)).toBe(CLIENT)
    } finally {
      if (before === undefined) delete process.env.TRUST_PROXY
      else process.env.TRUST_PROXY = before
    }
  })

  it('returns the forged value with `trustProxy: true`', async () => {
    const app = await appWith(true)
    expect(await ipSeenBy(app, PROXY, `${FORGED}, ${CLIENT}`)).toBe(FORGED)
  })
})

// The per-IP limit on the share-link exchange must hold when X-Forwarded-For changes on every request.
// Distinct link ids keep the per-link bucket from tripping first.
describe('a per-IP rate limit survives a rotating X-Forwarded-For', () => {
  const exchange = (app: FastifyInstance, id: string, xff: string) =>
    app.inject({ method: 'POST', url: `/public/share-links/${id}/token`, headers: { host: 'dev.localhost', 'x-forwarded-for': xff }, remoteAddress: '198.51.100.44' })
  const clear = async (app: FastifyInstance) => {
    const keys = await app.valkey.keys('rl:slx:*')
    if (keys.length) await app.valkey.del(...keys)
  }

  it('returns 429 on the 121st request despite rotating forged IPs', async () => {
    const app = await appWith(parseTrustProxy(undefined))
    await clear(app)
    const codes: number[] = []
    for (let i = 0; i < 121; i++) codes.push((await exchange(app, `rl-proxy-a-${i}`, `9.9.9.${i}`)).statusCode)
    await clear(app)
    expect(codes.slice(0, 120).every((c) => c === 404)).toBe(true)
    expect(codes[120]).toBe(429)
  })

  it('never reaches the limit with trustProxy set to true', async () => {
    const app = await appWith(true)
    await clear(app)
    const codes: number[] = []
    for (let i = 0; i < 121; i++) codes.push((await exchange(app, `rl-proxy-b-${i}`, `9.9.8.${i}`)).statusCode)
    await clear(app)
    expect(codes.includes(429), 'every request looked like a different client').toBe(false)
  })
})

describe('TRUST_PROXY parsing', () => {
  it('reads each documented form', () => {
    for (const off of [undefined, '', '  ', 'false', 'FALSE', 'off', '0']) expect(parseTrustProxy(off), String(off)).toBe(false)
    expect(parseTrustProxy('true')).toBe(true)
    expect(typeof parseTrustProxy('2')).toBe('function')
    expect(parseTrustProxy('loopback, uniquelocal')).toEqual(['loopback', 'uniquelocal'])
    expect(parseTrustProxy('10.0.0.0/8,192.168.1.5,fd00::/8')).toEqual(['10.0.0.0/8', '192.168.1.5', 'fd00::/8'])
  })

  it('rejects anything else, naming the bad entry', () => {
    for (const bad of ['banana', '10.0.0.0/33', '10.0.0.0/8/1', '300.1.1.1', 'loopback,nope', ',,']) {
      expect(() => parseTrustProxy(bad), bad).toThrow(/TRUST_PROXY/)
    }
    expect(() => parseTrustProxy('loopback,nope')).toThrow(/"nope"/)
  })
})
