// Search goes down and comes back while the site is in use. Meilisearch is the real one, reached through a
// TCP proxy that this file cuts, so the server sees the refused connections a dead pod gives.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'
import { drainOutbox } from '../search/index.js'
import { makeExecuteTool } from '../ai/tool-loop.js'

const word = `outage${Date.now().toString(36)}`
const target = new URL(process.env.MEILI_HOST ?? 'http://localhost:7700')
const sockets = new Set<Socket>()
let proxy: Server
let port = 0
let f: McpFixture
let ann: string
let outsider: string
let spaceId: string
const savedHost = process.env.MEILI_HOST

function listen(): Promise<void> {
  proxy = createServer((client) => {
    const upstream = connect(Number(target.port), target.hostname)
    for (const s of [client, upstream]) { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}) }
    client.pipe(upstream).pipe(client)
    client.on('close', () => upstream.destroy())
    upstream.on('close', () => client.destroy())
  })
  return new Promise((r) => proxy.listen(port, '127.0.0.1', () => { port = (proxy.address() as { port: number }).port; r() }))
}
async function cut(): Promise<void> {
  const closed = new Promise((r) => proxy.close(r))
  for (const s of sockets) s.destroy()
  await closed
}

const search = (sub: string) => f.http(sub, 'GET', `/search?q=${word}`)
const ids = (r: { body: unknown }) => (r.body as { results: { id: string }[] }).results.map((h) => h.id)
const queued = async (pageId: string) =>
  (await f.admin<{ claimed: boolean }[]>`SELECT claimed_at IS NOT NULL AS claimed FROM search_outbox WHERE page_id = ${pageId}`)

beforeAll(async () => {
  await listen()
  process.env.MEILI_HOST = `http://127.0.0.1:${port}`
  f = await mcpFixture('search-outage')
  ann = await f.member('Ann')
  outsider = await f.member('Oto')
  spaceId = await f.space(ann, 'Outage')
}, 60_000)

afterAll(async () => {
  if (!proxy.listening) await listen()
  await f.close()
  await cut()
  if (savedHost === undefined) delete process.env.MEILI_HOST; else process.env.MEILI_HOST = savedHost
}, 60_000)

describe('while search is down', () => {
  let before: string
  const during: string[] = []

  it('finds a page while up', async () => {
    before = await f.page(ann, spaceId, 'Before', { published: `${word} before` })
    await drainOutbox(f.app.searchDriver, { pageId: before })
    await expect.poll(async () => ids(await search(ann))).toContain(before)
  })

  it('answers "unavailable" and never an empty result, on every surface', async () => {
    await cut()
    const res = await search(ann)
    expect(res.status).toBe(503)
    expect(res.body).toMatchObject({ code: 'search_unavailable' })
    expect(JSON.stringify(res.body)).not.toMatch(/ECONNREFUSED|127\.0\.0\.1|meili/i)

    const mcp = await f.tool(ann, 'search', { query: word })
    expect(mcp.isError).toBe(true)
    expect(mcp.text).toContain('search is unavailable')
    expect(mcp.text).not.toContain('no results')

    const req = { user: { sub: ann, groups: [] }, tenant: { id: f.tenant.id, plan: 'pro' }, db: f.db, log: f.app.log }
    const assistant = await makeExecuteTool(req as never, f.app)('search', { query: word })
    expect(assistant).toMatchObject({ isError: true })
    expect(assistant.result).toContain('search is unavailable')
  })

  it('leaves the server ready', async () => {
    await f.app.searchHealth.check()
    const res = await f.app.inject({ method: 'GET', url: '/readyz' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ ok: true, deps: { search: false } })
  })

  it('creating, saving and publishing still work, and each change is queued', async () => {
    for (const n of [1, 2, 3]) {
      const created = await f.http(ann, 'POST', `/spaces/${spaceId}/pages`, { title: `During ${n}` })
      expect(created.status).toBe(201)
      const id = (created.body as { id: string }).id
      await f.setDraft(id, `${word} during ${n}`)
      expect((await f.http(ann, 'POST', `/pages/${id}/publish`)).status).toBe(200)
      during.push(id)
      expect((await queued(id)).length).toBeGreaterThan(0)
    }
  })

  it('a drain during the outage loses nothing and holds back only the row it tried', async () => {
    const seen: unknown[] = []
    await f.admin`UPDATE search_outbox SET claimed_at = NULL WHERE tenant_id = ${f.tenant.id}`
    // The real worker drains this whole queue, so it is not narrowed to one page here.
    expect(await drainOutbox(f.app.searchDriver, { onUnavailable: (e) => { seen.push(e) } })).toBe(0)
    expect(seen).toHaveLength(1)
    const rows = (await Promise.all(during.map(queued))).flat()
    expect(rows.length).toBeGreaterThanOrEqual(3)
    expect(rows.filter((r) => r.claimed).length).toBeLessThanOrEqual(1)
    // Narrowed to one page, so the row it tries is certainly one of ours: that row stays queued too.
    const rowIds = () => f.admin<{ id: string }[]>`SELECT id FROM search_outbox WHERE page_id = ${during[0]!} ORDER BY id`
    await f.admin`UPDATE search_outbox SET claimed_at = NULL WHERE page_id = ${during[0]!}`
    const kept = await rowIds()
    expect(await drainOutbox(f.app.searchDriver, { pageId: during[0]!, onUnavailable: () => {} })).toBe(0)
    expect(await rowIds()).toEqual(kept)
  })

  it('catches up after recovery, still showing each page only to people who may view it', async () => {
    await listen()
    await f.app.searchHealth.check()
    expect(f.app.searchHealth.up).toBe(true)
    // The one row the drain tried keeps its claim for two minutes. Stand in for that wait.
    await f.admin`UPDATE search_outbox SET claimed_at = now() - interval '3 minutes' WHERE claimed_at IS NOT NULL AND tenant_id = ${f.tenant.id}`
    for (let i = 0; i < 20 && (await drainOutbox(f.app.searchDriver)) > 0; i++) { /* as the worker does */ }
    for (const id of during) expect(await queued(id)).toEqual([])
    const found = await search(ann)
    expect(found.status).toBe(200)
    expect(ids(found).sort()).toEqual([before, ...during].sort())
    expect(ids(await search(outsider))).toEqual([])
  }, 60_000)
})
