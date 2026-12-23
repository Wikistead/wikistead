// The server sets its own security headers because ingress-nginx 1.12+ refuses `configuration-snippet`.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { applySecurityHeaders, FRAME_ANCESTORS_FLOOR } from '../security-headers.js'

let app: FastifyInstance

beforeAll(async () => {
  app = Fastify()
  app.addHook('onSend', async (req, reply, payload) => { applySecurityHeaders(req, reply); return payload })
  app.get('/plain', async () => ({ ok: true }))
  app.get('/own-csp', async (_req, reply) => {
    reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
    return { ok: true }
  })
  app.get('/own-referrer', async (_req, reply) => {
    reply.header('Referrer-Policy', 'no-referrer')
    return { ok: true }
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
})
afterAll(async () => { await app.close() })

/** Raw header lines, so two CSP headers stay separate. */
function wire(target: FastifyInstance, path: string): Promise<string[]> {
  const { port } = target.server.address() as AddressInfo
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path }, (res) => { res.resume(); res.on('end', () => done(res.rawHeaders)) })
    req.on('error', fail)
    req.end()
  })
}
const headerLines = (raw: string[], name: string) =>
  raw.flatMap((h, i) => (i % 2 === 0 && h.toLowerCase() === name ? [raw[i + 1]!] : []))

describe('applySecurityHeaders', () => {
  it('sets nosniff, the default Referrer-Policy and frame-ancestors on a plain response', async () => {
    const r = await app.inject({ method: 'GET', url: '/plain' })
    expect(r.headers['x-content-type-options']).toBe('nosniff')
    expect(r.headers['referrer-policy']).toBe('strict-origin-when-cross-origin')
    expect(r.headers['content-security-policy']).toBe(FRAME_ANCESTORS_FLOOR)
    expect(FRAME_ANCESTORS_FLOOR).toBe("frame-ancestors 'self'")
  })

  it('sends HSTS only for HTTPS requests', async () => {
    const plain = await app.inject({ method: 'GET', url: '/plain' })
    expect(plain.headers['strict-transport-security']).toBeUndefined()
    const tls = await app.inject({ method: 'GET', url: '/plain', headers: { 'x-forwarded-proto': 'https' } })
    expect(tls.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains')
  })

  it("keeps a route's own CSP and adds frame-ancestors as a separate header", async () => {
    expect(headerLines(await wire(app, '/own-csp'), 'content-security-policy')).toEqual([
      "default-src 'none'; frame-ancestors 'none'",
      "frame-ancestors 'self'",
    ])
  })

  it("keeps a route's own Referrer-Policy", async () => {
    expect(headerLines(await wire(app, '/own-referrer'), 'referrer-policy')).toEqual(['no-referrer'])
  })

  it('does not add frame-ancestors twice', async () => {
    const twice = Fastify()
    twice.addHook('onSend', async (req, reply, payload) => { applySecurityHeaders(req, reply); applySecurityHeaders(req, reply); return payload })
    twice.get('/x', async () => 'x')
    await twice.listen({ port: 0, host: '127.0.0.1' })
    expect(headerLines(await wire(twice, '/x'), 'content-security-policy')).toEqual(["frame-ancestors 'self'"])
    await twice.close()
  })
})
