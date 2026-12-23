import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import { gunzipSync } from 'node:zlib'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import type { AddressInfo } from 'node:net'
import Fastify from 'fastify'
import {
  bootErrorTracking, captureError, captureFastifyErrors, pinoErrorCaptureHook, flushErrorTracking, errorTrackingEnabled,
  resetReportedErrorsForTests,
} from '@wikistead/hooks'

let ingest: Server
let dsn = ''
const bodies: string[] = []

/** One event per envelope (the SDK sends each event in its own envelope). It is the item after the event header. */
function events(): Array<Record<string, unknown> & { raw: string }> {
  const out: Array<Record<string, unknown> & { raw: string }> = []
  for (const b of bodies) {
    const lines = b.split('\n')
    for (let i = 1; i < lines.length; i += 2) {
      const header = JSON.parse(lines[i] as string) as { type?: string }
      if (header.type === 'event' && lines[i + 1]) out.push({ ...(JSON.parse(lines[i + 1] as string) as Record<string, unknown>), raw: lines[i + 1] as string })
    }
  }
  return out
}

async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0)) // the console tap reports one microtask later
  await flushErrorTracking(5000)
}

const messageOf = (e: Record<string, unknown>) => ((e.exception as { values: Array<{ value?: string }> }).values[0]?.value ?? '')

beforeAll(async () => {
  ingest = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      bodies.push((req.headers['content-encoding'] === 'gzip' ? gunzipSync(buf) : buf).toString('utf8'))
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    })
  })
  await new Promise<void>((r) => ingest.listen(0, '127.0.0.1', r))
  dsn = `http://publickey@127.0.0.1:${(ingest.address() as AddressInfo).port}/1`
  // The one boot call every entrypoint makes. The env argument stands in for the pod's environment.
  expect(await bootErrorTracking('server', { SENTRY_DSN: dsn, SENTRY_ENVIRONMENT: 'test' })).toBe(true)
  expect(errorTrackingEnabled()).toBe(true)
})

afterAll(async () => {
  await new Promise<void>((r) => ingest.close(() => r()))
})

beforeEach(() => {
  bodies.length = 0
  resetReportedErrorsForTests()
})

describe('structural error reporting', () => {
  it('boot is idempotent, so a second entrypoint call does not re-initialise', async () => {
    const again = bootErrorTracking('job:other', { SENTRY_DSN: dsn })
    expect(await again).toBe(true)
  })

  it('console.error with an Error reports it, tagged with the service, without the console text', async () => {
    console.error('[worker:x] pass failed for Quarterly plan alice@example.com', new Error('database went away'))
    await settle()
    const ev = events()
    expect(ev).toHaveLength(1)
    expect(messageOf(ev[0]!)).toBe('database went away')
    expect((ev[0]!.tags as Record<string, string>).service).toBe('server')
    expect(bodies.join('\n')).not.toContain('Quarterly plan')
    expect(bodies.join('\n')).not.toContain('alice@example.com')
  })

  it('console.error of a string only (no Error) reports nothing', async () => {
    console.error('a plain line, nothing broke')
    await settle()
    expect(events()).toHaveLength(0)
  })

  it('console.warn with an Error reports it at level warning', async () => {
    console.warn('carried on', { err: new Error('cache unreachable') })
    await settle()
    const ev = events()
    expect(ev).toHaveLength(1)
    expect(ev[0]!.level).toBe('warning')
  })

  it('an Error seen by the tap and by captureError is reported once, with explicit tags', async () => {
    const err = new Error('outbox drain failed')
    console.error('[outbox]', err)
    captureError(err, { worker: 'outbox', tenantId: 't-1' })
    await settle()
    const ev = events()
    expect(ev).toHaveLength(1)
    expect((ev[0]!.tags as Record<string, string>).worker).toBe('outbox')
  })

  it('pino reports an Error logged at error level and ignores info', async () => {
    const app = Fastify({ logger: { level: 'info', hooks: { logMethod: pinoErrorCaptureHook } } })
    app.log.info({ err: new Error('just info') }, 'noise')
    app.log.error({ err: new Error('pino error path') }, 'route caught and logged')
    await app.close()
    await settle()
    expect(events().map(messageOf)).toEqual(['pino error path'])
  })

  it('Fastify reports a 5xx thrown out of a route (route template only) and skips a 4xx', async () => {
    const app = Fastify({ logger: false })
    captureFastifyErrors(app)
    app.get('/boom/:id', async () => { throw new Error('handler exploded') })
    app.get('/nope', async () => { throw Object.assign(new Error('bad input'), { statusCode: 400 }) })
    expect((await app.inject({ url: '/boom/0f8fad5b-d9cb-469f-a165-70867728950e' })).statusCode).toBe(500)
    expect((await app.inject({ url: '/nope' })).statusCode).toBe(400)
    await app.close()
    await settle()
    const ev = events()
    expect(ev.map(messageOf)).toEqual(['handler exploded'])
    expect((ev[0]!.tags as Record<string, string>).route).toBe('/boom/:id')
  })

  it('redacts share link ids, addresses, bearer tokens and URL queries on these paths', async () => {
    const LINK = '7c9e6679-7425-40de-944b-e07cc4f1b6b5'
    console.error('[share-link:revoke-fga-failed]', new Error(
      `cannot delete a tuple which does not exist: user: 'share_link:${LINK}', relation: 'viewer', object: 'page:p1' ` +
      `for bob@example.org via https://acme.example.com/share/${LINK}?token=abc Authorization: Bearer eyJhbGciOi.eyJzdWIi.c2ln`,
    ))
    await settle()
    const raw = bodies.join('\n')
    expect(events()).toHaveLength(1)
    for (const leak of [LINK, 'bob@example.org', 'token=abc', 'eyJhbGciOi.eyJzdWIi.c2ln']) expect(raw, `leaked: ${leak}`).not.toContain(leak)
    expect(raw).toContain('share_link:[redacted]')
  })

  it('a job that ends with a non-zero exit code is reported under its name', async () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const serverDir = resolve(here, '../..')
    const script = `
      import { bootErrorTracking } from '@wikistead/hooks'
      await bootErrorTracking('job:demo-sweep')
      process.exitCode = 1 // how sweeps report failure without throwing
    `
    const code = await new Promise<number | null>((r) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: serverDir, env: { ...process.env, SENTRY_DSN: dsn }, stdio: 'ignore' })
      child.on('exit', (c) => r(c))
    })
    expect(code).toBe(1)
    const ev = events()
    expect(ev.map(messageOf)).toEqual(['job:demo-sweep exited with code 1'])
    expect((ev[0]!.tags as Record<string, string>).worker).toBe('demo-sweep')
    expect((ev[0]!.tags as Record<string, string>).service).toBe('job:demo-sweep')
  }, 20_000)
})
