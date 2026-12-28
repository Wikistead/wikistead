// Buckets are checked before the lookup, so the limiter does not reveal whether a link id exists.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../app.js'
import { pool } from '../db/pool.js'

let app: FastifyInstance
const H = { host: 'dev.localhost' }
const tokenReq = (id: string, ip: string) =>
  app.inject({ method: 'POST', url: `/public/share-links/${id}/token`, headers: H, remoteAddress: ip })
const clearBuckets = async () => {
  const keys = await app.valkey.keys('rl:slx:*')
  if (keys.length) await app.valkey.del(...keys)
}

beforeAll(async () => {
  // The XFF test below acts as a reverse proxy at 172.16.0.1, so this app trusts the private ranges only.
  app = await buildApp({ trustProxy: ['uniquelocal'] })
  await app.ready()
  await clearBuckets() // keys from a previous run may still be in the 60s window
})
afterAll(async () => {
  await clearBuckets()
  await app.close()
  await pool.end()
})

describe('share-link exchange rate limit', () => {
  // One request per visitor, each from an address of its own, so only the per-link bucket can trip.
  const visitors = async (id: string, from: number, to: number) => {
    const codes: number[] = []
    for (let i = from; i < to; i += 50) {
      const batch = Array.from({ length: Math.min(50, to - i) }, (_, k) => tokenReq(id, `10.1.${(i + k) >> 8}.${(i + k) & 255}`))
      codes.push(...(await Promise.all(batch)).map((r) => r.statusCode))
    }
    return codes
  }

  it('lets 600 visitors open one link within a minute, and refuses the next with 429', async () => {
    const id = 'rl-link-aaaa'
    expect(new Set(await visitors(id, 0, 600))).toEqual(new Set([404])) // unknown id: 404 within the limit
    expect(await visitors(id, 600, 601)).toEqual([429])
  })

  it('429 carries Retry-After', async () => {
    await app.valkey.set('rl:slx:link:rl-link-bbbb', 600, 'EX', 60)
    const res = await tokenReq('rl-link-bbbb', '10.0.1.1')
    expect(res.statusCode).toBe(429)
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0)
  })

  it('lets 120 people behind one address open links, and refuses the next even with varied ids', async () => {
    const ip = '10.9.9.9'
    const codes: number[] = []
    for (let i = 0; i < 121; i++) codes.push((await tokenReq(`rl-ip-${i}`, ip)).statusCode)
    expect(codes.slice(0, 120).every((c) => c === 404)).toBe(true)
    expect(codes[120]).toBe(429)
  })

  // With a trusted proxy (TRUST_PROXY), the per-IP bucket must use the X-Forwarded-For client IP, or all
  // clients behind the proxy would share one bucket.
  const xffReq = (id: string, clientIp: string, proxyIp: string) =>
    app.inject({ method: 'POST', url: `/public/share-links/${id}/token`, headers: { ...H, 'x-forwarded-for': clientIp }, remoteAddress: proxyIp })

  it('keys the per-IP bucket on the X-Forwarded-For client IP (trustProxy), not the proxy socket', async () => {
    const PROXY = '172.16.0.1' // the reverse proxy's socket address, for every request
    // Client 1.1.1.1 with distinct link ids: 120 allowed, the next gets 429.
    const c1: number[] = []
    for (let i = 0; i < 121; i++) c1.push((await xffReq(`rl-xff-a-${i}`, '1.1.1.1', PROXY)).statusCode)
    expect(c1.slice(0, 120).every((c) => c === 404)).toBe(true)
    expect(c1[120]).toBe(429) // the client IP hit its own limit
    // Client 2.2.2.2 through the same proxy is independent and gets 404.
    expect((await xffReq('rl-xff-b-0', '2.2.2.2', PROXY)).statusCode).toBe(404)
  })
})
