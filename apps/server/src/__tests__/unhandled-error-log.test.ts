// Read from the real log stream, since Fastify logs through `reply.log`.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { Writable } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../app.js'

const lines: Record<string, unknown>[] = []
const stream = new Writable({
  write(chunk, _enc, cb) {
    for (const l of String(chunk).split('\n')) if (l.trim()) { try { lines.push(JSON.parse(l)) } catch { /* not json */ } }
    cb()
  },
})

let app: FastifyInstance

beforeAll(async () => {
  app = await buildApp({ logStream: stream })
  app.get('/__errlog_boom', async () => { throw new Error('kaboom-errlog') })
  app.get('/__errlog_library', async () => { throw Object.assign(new Error('duplicate key value (email)=(a@example.test)'), { code: '23505' }) })
  app.get('/__errlog_ours', async () => { throw Object.assign(new Error('the page tree is broken'), { statusCode: 500, code: 'page_tree_corrupt' }) })
  app.get('/__errlog_teapot', async () => { throw Object.assign(new Error('short and stout'), { statusCode: 418 }) })
  await app.ready()
}, 60_000)

afterAll(async () => { await app.close() })

const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'x-secret-header': 'do-not-log-me' }
const errorLines = () => lines.filter((l) => l.level === 50)

describe('unhandled route error logging', () => {
  it('logs one error line with request id, status and stack for a 500', async () => {
    lines.length = 0
    const res = await app.inject({ method: 'GET', url: '/__errlog_boom', headers: H })
    expect(res.statusCode).toBe(500)
    const errs = errorLines()
    expect(errs, JSON.stringify(lines)).toHaveLength(1)
    const line = errs[0]!
    expect(typeof line.reqId).toBe('string')
    expect((line.res as { statusCode?: number })?.statusCode).toBe(500)
    const err = line.err as { message?: string; stack?: string }
    expect(err?.message).toBe('kaboom-errlog')
    expect(err?.stack).toContain('kaboom-errlog')
    // No request headers or body (PII and secrets).
    const text = JSON.stringify(line)
    expect(text).not.toContain('do-not-log-me')
    expect(text).not.toContain('dev-token')
  })

  it('does not log a deliberate 4xx at error level', async () => {
    lines.length = 0
    const res = await app.inject({ method: 'GET', url: '/__errlog_teapot', headers: H })
    expect(res.statusCode).toBe(418)
    expect(errorLines()).toHaveLength(0)
  })

  it.each(['boom', 'library'])('tells the caller nothing about a fault nobody foresaw (%s)', async (name) => {
    lines.length = 0
    const res = await app.inject({ method: 'GET', url: `/__errlog_${name}`, headers: H })
    expect(res.statusCode).toBe(500)
    expect(res.json()).toMatchObject({ code: 'internal_error', detail: 'something went wrong on the server' })
    expect(res.body).not.toMatch(/kaboom|duplicate|example\.test|23505/)
    expect(JSON.stringify(errorLines()), 'the log has it').toMatch(/kaboom-errlog|duplicate key/)
  })

  it('passes on a fault we named ourselves', async () => {
    const res = await app.inject({ method: 'GET', url: '/__errlog_ours', headers: H })
    expect(res.json()).toMatchObject({ status: 500, code: 'page_tree_corrupt', detail: 'the page tree is broken' })
  })
})
