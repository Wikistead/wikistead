import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Socket } from 'node:net'
import { Counter, Gauge } from 'prom-client'
import { REQUEST_CONNECTIONS, reservedCount } from './db/pool.js'
import { metricsRegistry } from './metrics.js'

new Gauge({
  name: 'db_request_connections_in_use',
  help: 'Database connections that requests and background jobs hold right now.',
  registers: [metricsRegistry],
  collect() { this.set(reservedCount()) },
})
new Gauge({
  name: 'db_request_connections_max',
  help: 'How many database connections requests and background jobs can hold at once.',
  registers: [metricsRegistry],
}).set(REQUEST_CONNECTIONS)
export const connectionTimeouts = new Counter({
  name: 'db_request_connection_timeouts_total',
  help: 'Requests answered with 503 because no database connection became free in time.',
  registers: [metricsRegistry],
})

// Gives the connection a request holds back to the pool, once per request and however it ends.
//
// Fastify's `onResponse` does not run for every request, so this listens for the `close` of the response,
// or of its socket when an earlier answer on the same socket was still due. The handler can still be running
// then. A connection handed on under it would run its queries as another workspace, so it is kept until the
// handler has ended.

interface Use {
  /** The response is closed: sent in full, or the client left. */
  closed: boolean
  /** `body`: the hooks are done and Fastify reads the body. Nothing uses the connection then. */
  stage: 'hooks' | 'body' | 'work'
  /** Something answered, or the handler ended without an answer. */
  settled: boolean
  /** Handlers that have not ended. */
  running: number
  /** A streamed answer that can still produce data. */
  streaming: boolean
}

const uses = new WeakMap<FastifyRequest, Use>()

function releaseIfOver(req: FastifyRequest): void {
  const use = uses.get(req)
  if (!use?.closed || use.running > 0 || use.streaming) return
  if (use.stage !== 'body' && !use.settled) return
  req.db?.release().catch((err: unknown) => req.log.error({ err }, 'a connection could not be reset'))
}

// One listener for each socket: a client may send many requests on it without waiting for the answers.
const waiting = new WeakMap<Socket, Set<() => void>>()

/** Calls `closed` once, when the response closes or its socket does. */
function onClose(req: FastifyRequest, reply: FastifyReply, closed: () => void): void {
  const socket = req.raw.socket as Socket | undefined
  if (socket?.destroyed || reply.raw.destroyed) return closed()
  const end = (): void => {
    reply.raw.off('close', end)
    if (socket) waiting.get(socket)?.delete(end)
    closed()
  }
  reply.raw.once('close', end)
  if (typeof socket?.once !== 'function') return
  let ends = waiting.get(socket)
  if (!ends) {
    const all = ends = new Set()
    waiting.set(socket, all)
    socket.once('close', () => { for (const e of [...all]) e() })
  }
  ends.add(end)
}

const clientLeft = (): Error => Object.assign(new Error('the client left before its request was handled'), { statusCode: 400 })

/** Call before any route or hook that uses `req.db` is added. */
export function releaseRequestDb(app: FastifyInstance): void {
  app.addHook('onRoute', (route) => {
    const handler = route.handler
    route.handler = function (req, reply) {
      const use = uses.get(req)
      if (!use) return handler.call(this, req, reply)
      const over = (): void => { use.running--; use.settled = true; releaseIfOver(req) }
      use.running++
      let result: unknown
      try { result = handler.call(this, req, reply) } catch (e) { over(); throw e }
      if (typeof (result as Promise<unknown> | undefined)?.then === 'function') (result as Promise<unknown>).then(over, over)
      // It answers through `reply` later, which `onSend` sees.
      else use.running--
      return result
    }
  })

  app.addHook('onRequest', async (req, reply) => {
    const use: Use = { closed: false, stage: 'hooks', settled: false, running: 0, streaming: false }
    uses.set(req, use)
    onClose(req, reply, () => { use.closed = true; releaseIfOver(req) })
  })

  // No handler starts once the client is gone. Fastify would also wait forever for a body that never arrives.
  app.addHook('preParsing', async (req) => {
    const use = uses.get(req)
    if (!use) return
    use.stage = 'body'
    if (use.closed) throw clientLeft()
  })
  app.addHook('preValidation', async (req) => {
    const use = uses.get(req)
    if (!use) return
    // The connection may have gone back while the body was read.
    if (use.closed) throw clientLeft()
    use.stage = 'work'
  })

  app.addHook('onSend', async (req, _reply, payload) => {
    const use = uses.get(req)
    if (!use) return
    use.settled = true
    const stream = payload as { pipe?: unknown; destroyed?: boolean; once?: (event: 'close', fn: () => void) => void } | null
    if (typeof stream?.pipe === 'function' && stream.once && !stream.destroyed) {
      use.streaming = true
      stream.once('close', () => { use.streaming = false; releaseIfOver(req) })
    }
    releaseIfOver(req)
  })

  // `close` follows in any case. This runs a moment earlier, and with `inject`.
  app.addHook('onResponse', async (req, reply) => {
    const use = uses.get(req)
    if (!use) return
    use.closed = true
    // All of it was sent. Not every stream says that it closed.
    if (reply.raw.writableFinished) use.streaming = false
    releaseIfOver(req)
  })
}
