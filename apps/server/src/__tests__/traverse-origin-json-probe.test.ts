import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

// The release's self-host smoke walks the origin with scripts/traverse-origin.mjs. On a fresh
// self-host with no tenant yet, the OAuth discovery documents answer the server's own 404 problem
// document, which must not fail the smoke on a correct server. Only that answer is accepted. Any
// other status in a problem document still fails.
const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
const DISCOVERY = ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource']

let server: Server | undefined
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())))

async function walk(status: number, contentType: string): Promise<string> {
  server = createServer((req, res) => {
    if (DISCOVERY.includes(req.url ?? '')) {
      res.writeHead(status, { 'content-type': contentType })
      res.end(JSON.stringify({ status }))
      return
    }
    res.writeHead(418, { 'content-type': 'text/plain' })
    res.end('not under test')
  })
  server.on('upgrade', (_req, socket) => socket.destroy())
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  return new Promise((resolve) => {
    execFile('node', [join(root, 'scripts/traverse-origin.mjs'), '--base', `http://127.0.0.1:${port}`], { timeout: 60_000 }, (_e, out, err) =>
      resolve(`${out}\n${err}`),
    )
  })
}

const rowsFor = (output: string) =>
  DISCOVERY.map((p) => output.split('\n').find((l) => l.slice(5).startsWith(p)) ?? `(no row for ${p})`)

describe('traverse-origin JSON responses', () => {
  it('a 404 problem document (no tenant on this host yet) passes', async () => {
    for (const row of rowsFor(await walk(404, 'application/problem+json; charset=utf-8'))) expect(row).toMatch(/^ok {3}/)
  })

  it('a 200 JSON document passes', async () => {
    for (const row of rowsFor(await walk(200, 'application/json; charset=utf-8'))) expect(row).toMatch(/^ok {3}/)
  })

  it('fails on a problem document with any other status', async () => {
    for (const row of rowsFor(await walk(500, 'application/problem+json'))) {
      expect(row).toMatch(/^FAIL /)
      expect(row).toContain('(status 500)')
    }
  })
})
