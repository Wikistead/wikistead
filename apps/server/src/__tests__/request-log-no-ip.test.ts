// The request log records method, path and host but never the client address or port, whether it
// comes from the socket or a forwarded header.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { Writable } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../app.js'

const lines: Record<string, unknown>[] = []
const raw: string[] = []
const stream = new Writable({
  write(chunk, _enc, cb) {
    for (const l of String(chunk).split('\n')) if (l.trim()) { raw.push(l); try { lines.push(JSON.parse(l)) } catch { /* not json */ } }
    cb()
  },
})

const PEER = '203.0.113.77'
const FORWARDED = '198.51.100.23'
let app: FastifyInstance
let proxied: FastifyInstance

beforeAll(async () => {
  app = await buildApp({ logStream: stream })
  app.get('/__log_boom', async () => { throw new Error('kaboom-log') })
  app.get('/__tuple_error', async () => {
    throw Object.assign(new Error('cannot delete share_link:0b5f6c1e-9a51-4a52-8d0e-5b1f2c3d4e5f'), { requestData: { user: 'share_link:0b5f6c1e-9a51-4a52-8d0e-5b1f2c3d4e5f' } })
  })
  await app.ready()
  // Behind a trusted proxy `req.ip` is the forwarded client address.
  proxied = await buildApp({ logStream: stream, trustProxy: true })
  await proxied.ready()
}, 60_000)
afterAll(async () => { await app.close(); await proxied.close() })

describe('no client address in the request log', () => {
  it('logs method, path and host but no address or port', async () => {
    lines.length = 0; raw.length = 0
    const res = await app.inject({ method: 'GET', url: '/healthz', remoteAddress: PEER, headers: { host: 'dev.localhost' } })
    expect(res.statusCode).toBe(200)
    const reqLines = lines.filter((l) => l.req)
    expect(reqLines.length, 'the request was logged').toBeGreaterThan(0)
    for (const l of reqLines) {
      const r = l.req as Record<string, unknown>
      expect(r.method).toBe('GET')
      expect(r.url).toBe('/healthz')
      expect(r.host).toBe('dev.localhost')
      expect(r, 'no client address key').not.toHaveProperty('remoteAddress')
      expect(r, 'no client port key').not.toHaveProperty('remotePort')
    }
    expect(raw.join('\n')).not.toContain(PEER)
  })

  it('omits the forwarded client address behind a trusted proxy', async () => {
    lines.length = 0; raw.length = 0
    const res = await proxied.inject({ method: 'GET', url: '/healthz', remoteAddress: '10.0.0.5', headers: { host: 'dev.localhost', 'x-forwarded-for': FORWARDED } })
    expect(res.statusCode).toBe(200)
    expect(lines.filter((l) => l.req).length).toBeGreaterThan(0)
    expect(raw.join('\n')).not.toContain(FORWARDED)
    expect(raw.join('\n')).not.toContain('10.0.0.5')
  })

  it('redacts share link ids and query values', async () => {
    lines.length = 0; raw.length = 0
    const link = '0b5f6c1e-9a51-4a52-8d0e-5b1f2c3d4e5f'
    for (const url of [`/public/share-links/${link}/token?token=tok-noip`, `/email/unsubscribe?token=tok-noip`, `/auth/callback?code=tok-noip&state=tok-noip`]) {
      await app.inject({ method: 'GET', url, headers: { host: 'dev.localhost' } })
    }
    const urls = lines.filter((l) => l.req).map((l) => (l.req as { url: string }).url)
    expect(urls).toEqual(expect.arrayContaining(['/public/share-links/[masked]', '/email/unsubscribe', '/auth/callback']))
    expect(raw.join('\n')).not.toContain('tok-noip')
    expect(raw.join('\n')).not.toContain(link)
  })

  it('truncates a share link id quoted in an error', async () => {
    lines.length = 0; raw.length = 0
    await app.inject({ method: 'GET', url: '/__tuple_error', headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' } })
    expect(lines.some((l) => l.level === 50), 'the error was logged').toBe(true)
    expect(raw.join('\n')).toContain('share_link:0b5f6c1e…')
    expect(raw.join('\n')).not.toContain('9a51-4a52')
  })

  it('error lines carry no address either', async () => {
    lines.length = 0; raw.length = 0
    await app.inject({ method: 'GET', url: '/__log_boom', remoteAddress: PEER, headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' } })
    expect(lines.some((l) => l.level === 50), 'the error was logged').toBe(true)
    expect(raw.join('\n')).not.toContain(PEER)
  })
})
