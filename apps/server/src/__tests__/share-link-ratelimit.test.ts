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
  it('returns 429 on the 11th request for one id, and 404 before that', async () => {
    const id = 'rl-link-aaaa'
    const codes: number[] = []
    // distinct IPs so only the per-link bucket (10) can trip
    for (let i = 0; i < 11; i++) codes.push((await tokenReq(id, `10.0.0.${i + 1}`)).statusCode)
    expect(codes.slice(0, 10).every((c) => c === 404)).toBe(true) // unknown id: 404 within the limit
    expect(codes[10]).toBe(429) // 11th exceeds the per-link window
  })

  it('429 carries Retry-After', async () => {
    const id = 'rl-link-bbbb'
    let last: Awaited<ReturnType<typeof tokenReq>> | undefined
    for (let i = 0; i < 11; i++) last = await tokenReq(id, `10.0.1.${i + 1}`)
    expect(last!.statusCode).toBe(429)
    expect(Number(last!.headers['retry-after'])).toBeGreaterThan(0)
  })

  it('the 31st hit from one IP gets 429 even with varied ids', async () => {
    const ip = '10.9.9.9'
    const codes: number[] = []
    for (let i = 0; i < 31; i++) codes.push((await tokenReq(`rl-ip-${i}`, ip)).statusCode)
    expect(codes.slice(0, 30).every((c) => c === 404)).toBe(true)
    expect(codes[30]).toBe(429)
  })

  // With a trusted proxy (TRUST_PROXY), the per-IP bucket must use the X-Forwarded-For client IP, or all
  // clients behind the proxy would share one bucket.
  const xffReq = (id: string, clientIp: string, proxyIp: string) =>
    app.inject({ method: 'POST', url: `/public/share-links/${id}/token`, headers: { ...H, 'x-forwarded-for': clientIp }, remoteAddress: proxyIp })

  it('keys the per-IP bucket on the X-Forwarded-For client IP (trustProxy), not the proxy socket', async () => {
    const PROXY = '172.16.0.1' // the reverse proxy's socket address, for every request
    // Client 1.1.1.1 with distinct link ids: 30 allowed, the 31st gets 429.
    const c1: number[] = []
    for (let i = 0; i < 31; i++) c1.push((await xffReq(`rl-xff-a-${i}`, '1.1.1.1', PROXY)).statusCode)
    expect(c1.slice(0, 30).every((c) => c === 404)).toBe(true)
    expect(c1[30]).toBe(429) // the client IP hit its own limit
    // Client 2.2.2.2 through the same proxy is independent and gets 404.
    expect((await xffReq('rl-xff-b-0', '2.2.2.2', PROXY)).statusCode).toBe(404)
  })
})
