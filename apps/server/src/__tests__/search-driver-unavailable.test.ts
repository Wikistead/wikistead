// What the built-in driver does when Meilisearch misbehaves, against a stand-in HTTP server: every "cannot
// answer" becomes SearchUnavailableError (never an empty result), and the health check only reads.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { isSearchUnavailable } from '@wikistead/hooks'
import { LogicalSearchDriver } from '../search/index.js'
import { setEmbedderForTests } from '../embeddings/embedder.js'

const ALL = ['tenantId', 'viewerUsers', 'viewerGroups', 'isPublic', 'spaceId', 'tenantWide', 'id']
let server: Server
let driver: LogicalSearchDriver
let seen: string[] = []
let answer: { status: number; body: unknown } | 'hang' | 'html'
const savedHost = process.env.MEILI_HOST

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    if (answer === 'hang') return
    if (answer === 'html') { res.writeHead(502, { 'content-type': 'text/html' }).end('<h1>Bad gateway</h1>'); return }
    res.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  process.env.MEILI_HOST = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  setEmbedderForTests(null)
  driver = new LogicalSearchDriver()
})
afterAll(async () => {
  setEmbedderForTests(undefined)
  if (savedHost === undefined) delete process.env.MEILI_HOST; else process.env.MEILI_HOST = savedHost
  server.closeAllConnections()
  await new Promise((r) => server.close(r))
})
beforeEach(() => { seen = [] })

const search = (vector?: number[]) => driver.search({ tenantId: 't', userId: 'u', groups: [], q: 'x', ...(vector ? { vector } : {}) })
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('should have failed') }, (e: unknown) => e)
const apiError = (status: number, code: string) => ({ status, body: { message: code, code, type: 'x', link: '' } })

describe('the driver when Meilisearch cannot answer', () => {
  it.each([[500, 'internal'], [503, 'unavailable'], [403, 'invalid_api_key'], [404, 'index_not_found']])('%i %s is unavailable for a search', async (status, code) => {
    answer = apiError(status, code)
    expect(isSearchUnavailable(await failure(search()))).toBe(true)
  })

  it('a gateway error page is unavailable too', async () => {
    answer = 'html'
    expect(isSearchUnavailable(await failure(search()))).toBe(true)
  })

  it('a request Meilisearch refuses as malformed is our fault, so it stays an ordinary error', async () => {
    answer = apiError(400, 'invalid_search_filter')
    expect(isSearchUnavailable(await failure(search()))).toBe(false)
  })

  it('a refused connection is unavailable for reads and writes', async () => {
    const port = process.env.MEILI_HOST
    process.env.MEILI_HOST = 'http://127.0.0.1:1'
    const gone = new LogicalSearchDriver()
    process.env.MEILI_HOST = port
    expect(isSearchUnavailable(await failure(gone.search({ tenantId: 't', userId: 'u', groups: [], q: 'x' })))).toBe(true)
    expect(isSearchUnavailable(await failure(gone.deleteDoc('p')))).toBe(true)
    expect(isSearchUnavailable(await failure(gone.checkIndex()))).toBe(true)
  })

  it('a search that hangs gives up in seconds and is not sent twice', async () => {
    answer = 'hang'
    const started = Date.now()
    expect(isSearchUnavailable(await failure(search([0.1])))).toBe(true)
    expect(Date.now() - started).toBeLessThan(8000)
    expect(seen).toHaveLength(1)
  }, 15_000)
})

describe('checkIndex', () => {
  it('reads and never writes: a settings write per probe queued about 50,000 tasks a day', async () => {
    answer = { status: 200, body: ALL }
    expect(await driver.checkIndex()).toBe(true)
    expect(seen).toEqual(['GET /indexes/pages/settings/filterable-attributes'])
  })
  it('is false when the index is missing or lacks a setting', async () => {
    answer = apiError(404, 'index_not_found')
    expect(await driver.checkIndex()).toBe(false)
    answer = { status: 200, body: ALL.slice(1) }
    expect(await driver.checkIndex()).toBe(false)
  })
})
