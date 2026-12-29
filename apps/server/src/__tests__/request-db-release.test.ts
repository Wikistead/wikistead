// A client can leave at any moment. The connection its request holds must come back, but not while the
// handler still runs a query on it: another workspace could get it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { connect, type AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import type { Sql } from 'postgres'
import type { Tenant } from '@wikistead/types'
import { pool, reservedCount } from '../db/pool.js'
import { acquireTenantDb } from '../db/index.js'
import { hijackWithRelease } from '../hijack-release.js'
import { TenantRegistry } from '../db/registry.js'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'

// The pool that serves requests has 20.
const MORE_THAN_THE_POOL = 25

let app: FastifyInstance
let port: number
let cookie: string
let tenantId: string
/** What each handler saw before and after its client left. */
let bodies = 0
let seen: { before: string; after: string; pids: [number, number] }[] = []

const who = async (sql: Sql) => (await sql<{ tenant: string; pid: number }[]>`SELECT current_setting('app.tenant_id') AS tenant, pg_backend_pid() AS pid`)[0]!
const until = async (what: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms
  while (!what() && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
}

const head = (method: string, path: string, more: string) => `${method} ${path} HTTP/1.1\r\nHost: dev.localhost\r\nCookie: ${cookie}\r\n${more}\r\n`

/** Sends a request, and hangs up after `ms`. */
const leave = (path: string, ms: number, method = 'GET', more = '', body = '') => new Promise<void>((resolve) => {
  const socket = connect(port, '127.0.0.1', () => {
    socket.write(head(method, path, more) + body)
    setTimeout(() => { socket.destroy(); resolve() }, ms)
  })
  socket.on('error', () => resolve())
})

/** The status line of an answer, or 'no answer'. */
const status = (path: string) => new Promise<string>((resolve) => {
  const socket = connect(port, '127.0.0.1', () => socket.write(head('GET', path, 'Connection: close\r\n')))
  const timer = setTimeout(() => { socket.destroy(); resolve('no answer') }, 5000)
  socket.once('data', (d) => { clearTimeout(timer); socket.destroy(); resolve(d.toString().split('\r\n')[0]!) })
})

beforeAll(async () => {
  app = await buildApp()
  app.get('/test/slow', async (req) => {
    const before = await who(req.db.sql)
    await req.db.sql`SELECT pg_sleep(0.4)`
    const after = await who(req.db.sql)
    seen.push({ before: before.tenant, after: after.tenant, pids: [before.pid, after.pid] })
    return { ok: true }
  })
  app.get('/test/throws', async (req) => {
    await req.db.sql`SELECT pg_sleep(0.4)`
    throw new Error('failed')
  })
  app.post('/test/body', async () => { bodies++; await new Promise((r) => setTimeout(r, 400)); return { ok: true } })
  app.delete('/test/body', async () => ({ ok: true }))
  app.get('/test/nothing', async (req) => { await req.db.sql`SELECT pg_sleep(0.4)` })
  app.get('/test/answers-first', async (req, reply) => {
    void reply.send({ ok: true })
    await req.db.sql`SELECT pg_sleep(0.4)`
    const { tenant, pid } = await who(req.db.sql)
    seen.push({ before: tenantId, after: tenant, pids: [pid, pid] })
  })
  app.get('/test/hijacked', async (req, reply) => {
    await hijackWithRelease(req, reply, async () => {
      reply.raw.writeHead(200)
      reply.raw.write('some')
      await req.db.sql`SELECT pg_sleep(0.4)`
      reply.raw.end()
    })
  })
  app.get('/test/stream', async (req) => Readable.from((async function* () {
    const before = await who(req.db.sql)
    yield 'some'
    await req.db.sql`SELECT pg_sleep(0.4)`
    const after = await who(req.db.sql)
    seen.push({ before: before.tenant, after: after.tenant, pids: [before.pid, after.pid] })
    yield 'more'
    await new Promise((r) => setTimeout(r, 60_000).unref())
  })(), { objectMode: false }))
  await app.listen({ port: 0, host: '127.0.0.1' })
  port = (app.server.address() as AddressInfo).port
  tenantId = (await new TenantRegistry(pool).findBySlug('dev'))!.id
  cookie = `${SESSION_COOKIE}=${await createSession({ tenantId, sub: 'dev-user', role: 'admin' })}`
}, 60_000)

afterAll(async () => { await app.close(); await pool.end({ timeout: 1 }) }, 60_000)

describe('the connection of a request whose client left', () => {
  it.each(['/test/slow', '/test/stream'])('stays with the handler until its last query, under its own workspace: %s', async (path) => {
    seen = []
    await Promise.all(Array.from({ length: 10 }, () => leave(path, 200)))
    await new Promise((r) => setTimeout(r, 50))
    // The clients are gone, and every handler is still in its query. Another workspace asks for connections.
    expect(seen).toHaveLength(0)
    expect(reservedCount()).toBe(10)
    const others = await Promise.all(Array.from({ length: 10 }, () => acquireTenantDb({ id: 'another-workspace', isolation: 'logical' } as Tenant)))
    try {
      const pids = (await Promise.all(others.map((o) => who(o.sql)))).map((r) => r.pid)
      await until(() => seen.length === 10)
      expect(seen).toHaveLength(10)
      for (const s of seen) {
        expect([s.before, s.after]).toEqual([tenantId, tenantId])
        expect(s.pids[1]).toBe(s.pids[0])
        expect(pids).not.toContain(s.pids[1])
      }
    } finally { for (const o of others) await o.release() }
    await until(() => reservedCount() === 0)
    expect(reservedCount()).toBe(0)
  }, 40_000)

  it('stays with a handler that goes on after its answer', async () => {
    seen = []
    expect(await status('/test/answers-first')).toBe('HTTP/1.1 200 OK')
    expect(reservedCount()).toBe(1)
    await until(() => reservedCount() === 0)
    expect(seen.map((s) => s.after)).toEqual([tenantId])
    expect(reservedCount()).toBe(0)
  }, 40_000)

  it('lets a request that arrived in full run to its end', async () => {
    bodies = 0
    await leave('/test/body', 300, 'POST', 'Content-Type: application/json\r\nContent-Length: 2\r\n', '{}')
    await until(() => reservedCount() === 0)
    expect({ bodies, held: reservedCount() }).toEqual({ bodies: 1, held: 0 })
  }, 40_000)

  it.each([
    ['in the middle of its body', '/test/body', 'POST', 'Content-Type: application/json\r\nContent-Length: 1000\r\n', '{"a":'],
    ['before the handler failed', '/test/throws', 'GET', '', ''],
    ['before a handler that answers nothing ended', '/test/nothing', 'GET', '', ''],
    ['from a hijacked answer', '/test/hijacked', 'GET', '', ''],
    ['from a streamed answer', '/test/stream', 'GET', '', ''],
    ['before the request was looked at', '/test/slow', 'GET', '', '', 5],
    ['before its body was looked at', '/test/body', 'POST', 'Content-Type: application/json\r\nContent-Length: 1000\r\n', '{"a":', 5],
    ['before its empty JSON body was looked at', '/test/body', 'POST', 'Content-Type: application/json\r\nContent-Length: 0\r\n', '', 5],
    ['before a DELETE that names a type and sends nothing was looked at', '/test/body', 'DELETE', 'Content-Type: application/json\r\n', '', 5],
    ['while the handler ran', '/test/slow', 'GET', '', ''],
  ])('comes back: %s', async (_when, path, method, more, body, ms = 200) => {
    await Promise.all(Array.from({ length: MORE_THAN_THE_POOL }, () => leave(path, ms, method, more, body)))
    await new Promise((r) => setTimeout(r, 300)) // some have not asked for their connection yet
    await until(() => reservedCount() === 0)
    expect({ held: reservedCount(), next: await status('/test/slow'), ready: await status('/readyz') })
      .toEqual({ held: 0, next: 'HTTP/1.1 200 OK', ready: 'HTTP/1.1 200 OK' })
  }, 40_000)
})

describe('the connections of clients that behave worse', () => {
  const back = async () => {
    await new Promise((r) => setTimeout(r, 300))
    await until(() => reservedCount() === 0)
    return { held: reservedCount(), next: await status('/test/slow') }
  }

  it('come back when several requests were sent on one socket', async () => {
    for (const ms of [5, 30, 200, 500]) {
      await Promise.all(Array.from({ length: 6 }, () => new Promise<void>((resolve) => {
        const socket = connect(port, '127.0.0.1', () => {
          socket.write(head('GET', '/test/slow', '').repeat(4))
          setTimeout(() => { socket.destroy(); resolve() }, ms)
        })
        socket.on('error', () => resolve())
      })))
      expect(await back()).toEqual({ held: 0, next: 'HTTP/1.1 200 OK' })
    }
  }, 60_000)

  it('are answered on one socket when it stays open, without a listener for each request', async () => {
    const warnings: string[] = []
    const heard = (w: Error) => warnings.push(w.name)
    process.on('warning', heard)
    const answers = await new Promise<number>((resolve) => {
      let got = ''
      const socket = connect(port, '127.0.0.1', () => socket.write(head('POST', '/test/body', 'Content-Length: 0\r\n').repeat(15)))
      socket.on('data', (d) => { got += d; if (got.split('HTTP/1.1 200').length === 16) { socket.destroy(); resolve(15) } })
      setTimeout(() => { socket.destroy(); resolve(got.split('HTTP/1.1 200').length - 1) }, 8_000)
    })
    process.off('warning', heard)
    expect({ answers, warnings }).toEqual({ answers: 15, warnings: [] })
    expect(await back()).toEqual({ held: 0, next: 'HTTP/1.1 200 OK' })
  }, 40_000)

  it('come back whenever they leave', async () => {
    const json = 'Content-Type: application/json\r\n'
    const kinds = [
      ['GET', '/test/slow', '', ''], ['GET', '/test/throws', '', ''], ['GET', '/test/nothing', '', ''], ['GET', '/test/stream', '', ''], ['GET', '/test/hijacked', '', ''],
      ['POST', '/test/body', `${json}Content-Length: 0\r\n`, ''], ['POST', '/test/body', `${json}Content-Length: 2\r\n`, '{}'], ['POST', '/test/body', `${json}Content-Length: 90\r\n`, '{'],
      ['POST', '/test/body', `${json}Transfer-Encoding: chunked\r\n`, '1\r\n{\r\n'], ['DELETE', '/test/body', json, ''], ['GET', '/readyz', '', ''], ['GET', '/spaces', '', ''], ['GET', '/nowhere', '', ''],
    ] as const
    const log: string[] = []
    for (let round = 0; round < 6; round++) {
      await Promise.all(Array.from({ length: 40 }, () => {
        const [method, path, more, body] = kinds[Math.floor(Math.random() * kinds.length)]!
        const ms = Math.floor(Math.random() ** 2 * 120)
        log.push(`${method} ${path} ${more.trim()} ${ms}`)
        return leave(path, ms, method, more, body)
      }))
    }
    expect(await back(), log.join('\n')).toEqual({ held: 0, next: 'HTTP/1.1 200 OK' })
  }, 60_000)
})

describe('a connection that could not be set up', () => {
  it('goes back to the pool', async () => {
    // Postgres refuses a NUL byte, so setting the workspace fails.
    const broken = { id: 'a\0b', isolation: 'logical' } as Tenant
    for (let i = 0; i < 3; i++) await expect(acquireTenantDb(broken)).rejects.toThrow()
    expect(reservedCount()).toBe(0)
  })
})
