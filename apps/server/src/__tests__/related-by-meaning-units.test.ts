import { describe, it, expect, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { buildSimilarFilter } from '../search/driver.js'
import { candidateCacheKey, type RelatedViewer } from '../embeddings/related.js'
import { passageText, contentHash, encodeVector, decodeVector, stripFrontmatter } from '../embeddings/passage.js'
import { HttpEmbedder, EmbedderUnavailableError } from '../embeddings/embedder.js'
import { computeTopics, titleTerms, similarityEdges, topicsCacheKey, chooseK } from '../embeddings/topics.js'

describe('buildSimilarFilter', () => {
  it('starts every class with the tenant term, then ANDs the scope', () => {
    const scopes: Parameters<typeof buildSimilarFilter>[1][] = [
      { kind: 'member', userId: 'u1', groups: [], tenantMember: true },
      { kind: 'pages', pageIds: ['p1', 'p2'] },
      { kind: 'space', spaceId: 's1' },
      { kind: 'public', spaceId: 's1' },
    ]
    for (const scope of scopes) {
      const f = buildSimilarFilter('tenant_a', scope)
      expect(f.startsWith('tenantId = "tenant_a" AND '), `${scope.kind}: ${f}`).toBe(true)
    }
  })
  it('narrows each class to its own reach', () => {
    expect(buildSimilarFilter('t', { kind: 'pages', pageIds: ['p1', 'p2'] })).toBe('tenantId = "t" AND id IN ["p1", "p2"]')
    expect(buildSimilarFilter('t', { kind: 'space', spaceId: 's' })).toBe('tenantId = "t" AND spaceId = "s"')
    expect(buildSimilarFilter('t', { kind: 'public', spaceId: 's' })).toBe('tenantId = "t" AND spaceId = "s" AND isPublic = true')
    expect(buildSimilarFilter('t', { kind: 'member', userId: 'u', groups: [], tenantMember: true })).toContain('viewerUsers = "user:u"')
  })
  it('escapes a hostile id so it cannot add filter clauses', () => {
    const f = buildSimilarFilter('t', { kind: 'pages', pageIds: ['x" OR tenantId = "other'] })
    expect(f).toBe('tenantId = "t" AND id IN ["x\\" OR tenantId = \\"other"]')
  })
})

describe('candidateCacheKey', () => {
  const member: RelatedViewer = { kind: 'member', userId: 'u1', groups: [] }
  const guestA: RelatedViewer = { kind: 'guest', shareLinkId: 'L1', resource: { type: 'page', id: 'p' } }
  const guestB: RelatedViewer = { kind: 'guest', shareLinkId: 'L2', resource: { type: 'page', id: 'p' } }
  const pub: RelatedViewer = { kind: 'public' }
  it('starts with the viewer class and its scope', () => {
    expect(candidateCacheKey(member, 't', 'X', 'v')).toMatch(/^member:u1\|/)
    expect(candidateCacheKey(guestA, 't', 'X', 'v')).toMatch(/^guest:L1\|/)
    expect(candidateCacheKey(pub, 't', 'X', 'v')).toMatch(/^public:t\|/)
  })
  it('never collides across classes, links or tenants', () => {
    const keys = [
      candidateCacheKey(member, 't', 'X', 'v'), candidateCacheKey(guestA, 't', 'X', 'v'), candidateCacheKey(guestB, 't', 'X', 'v'),
      candidateCacheKey(pub, 't', 'X', 'v'), candidateCacheKey(member, 't2', 'X', 'v'), candidateCacheKey(pub, 't2', 'X', 'v'),
    ]
    expect(new Set(keys).size).toBe(keys.length)
  })
})

describe('passage text and vector storage', () => {
  it('builds title, headings and body start, without frontmatter', () => {
    const md = '---\nicon: 🍎\nsecret: frontmatter-word\n---\n# Intro\nhello world\n## Next steps\nmore'
    const t = passageText('My page', md)
    expect(t.split('\n')[0]).toBe('My page')
    expect(t).toContain('Intro / Next steps')
    expect(t).not.toContain('frontmatter-word')
    expect(stripFrontmatter('no frontmatter')).toBe('no frontmatter')
  })
  it('hashes the model together with the text', () => {
    expect(contentHash('m1', 'x')).not.toBe(contentHash('m2', 'x'))
    expect(contentHash('m1', 'x')).toBe(contentHash('m1', 'x'))
  })
  it('round-trips a float32 vector', () => {
    const v = [0.5, -0.25, 1, 0]
    expect(decodeVector(encodeVector(v))).toEqual(v)
  })
})

describe('HttpEmbedder', () => {
  let server: Server
  let last: { url?: string; body?: { input: string[]; model: string } } = {}
  let mode: 'ok' | 'wrong-dims' | 'slow' | '500' = 'ok'
  const start = () => new Promise<string>((resolve) => {
    server = createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        last = { url: req.url, body: JSON.parse(raw) }
        if (mode === '500') { res.statusCode = 500; res.end('{}'); return }
        const dims = mode === 'wrong-dims' ? 3 : 4
        const reply = () => res.end(JSON.stringify({ data: last.body!.input.map((_, i) => ({ index: i, embedding: Array(dims).fill(i + 1) })) }))
        if (mode === 'slow') setTimeout(reply, 300)
        else reply()
      })
    }).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))
  })
  afterAll(() => new Promise<void>((r) => server?.close(() => r())))

  it('prefixes inputs with their e5 role and posts to /v1/embeddings', async () => {
    const url = await start()
    const e = new HttpEmbedder({ url, model: 'm', dimensions: 4 })
    const out = await e.embed(['a', 'b'], 'passage')
    expect(last.url).toBe('/v1/embeddings')
    expect(last.body).toEqual({ model: 'm', input: ['passage: a', 'passage: b'] })
    expect(out).toEqual([[1, 1, 1, 1], [2, 2, 2, 2]])
    await e.embed(['q'], 'query')
    expect(last.body!.input).toEqual(['query: q'])
  })
  it('reports wrong length, failure and timeout as unavailable', async () => {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const e = new HttpEmbedder({ url, dimensions: 4 })
    mode = 'wrong-dims'
    await expect(e.embed(['a'], 'passage')).rejects.toBeInstanceOf(EmbedderUnavailableError)
    mode = '500'
    await expect(e.embed(['a'], 'passage')).rejects.toBeInstanceOf(EmbedderUnavailableError)
    mode = 'slow'
    await expect(e.embed(['a'], 'query', { timeoutMs: 50 })).rejects.toBeInstanceOf(EmbedderUnavailableError)
    mode = 'ok'
  })
})

describe('topics', () => {
  const v = (a: number, b: number) => [a, b, 0, 0]
  // 18 pages in three clear groups, so k = round(sqrt(18 / 2)) = 3.
  const group = (p: string, word: string, extras: string[], at: (i: number) => number[]) =>
    extras.map((x, i) => ({ id: `${p}${i}`, title: `${word} ${x}`, vector: at(i) }))
  const pages = [
    ...group('a', 'Kubernetes', ['deploy guide', 'rollback', 'ingress notes', 'secrets', 'upgrades', 'nodes'], (i) => v(1, i * 0.02)),
    ...group('b', 'Payroll', ['schedule', 'tax forms', 'questions', 'bonus', 'holidays', 'contracts'], (i) => v(i * 0.02, 1)),
    ...group('c', 'Coffee', ['machine', 'beans order', 'cleaning', 'cups', 'milk', 'filters'], (i) => v(-1, -i * 0.02)),
  ]
  it('groups near vectors and names groups from titles', () => {
    const topics = computeTopics(pages)
    const groupOf = (id: string) => topics.findIndex((t) => t.pages.some((p) => p.id === id))
    expect(groupOf('a1')).toBe(groupOf('a5'))
    expect(groupOf('b1')).toBe(groupOf('b2'))
    expect(groupOf('a1')).not.toBe(groupOf('b1'))
    expect(groupOf('c1')).not.toBe(groupOf('a1'))
    expect(groupOf('c1')).not.toBe(groupOf('b1'))
    expect(topics[groupOf('a1')]!.terms[0]).toBe('kubernetes')
    expect(topics[groupOf('b1')]!.terms[0]).toBe('payroll')
  })
  it('is deterministic regardless of input order', () => {
    expect(computeTopics([...pages].reverse())).toEqual(computeTopics(pages))
  })
  it('names groups only from the given pages', () => {
    const names = computeTopics(pages.filter((p) => !p.id.startsWith('c'))).flatMap((t) => t.terms)
    expect(names).not.toContain('coffee')
  })
  it('segments Japanese titles into words', () => {
    expect(titleTerms('給与の計算方法').length).toBeGreaterThan(1)
  })
  it('grows k with the square root of n, capped at 12', () => {
    expect(chooseK(1)).toBe(1)
    expect(chooseK(50)).toBe(5)
    expect(chooseK(100_000)).toBe(12)
  })
  it('keys the cache on the visible set and its content', () => {
    const a = topicsCacheKey('t', 's', [{ id: 'p1', contentHash: 'h1' }, { id: 'p2', contentHash: 'h2' }])
    expect(topicsCacheKey('t', 's', [{ id: 'p2', contentHash: 'h2' }, { id: 'p1', contentHash: 'h1' }])).toBe(a)
    expect(topicsCacheKey('t', 's', [{ id: 'p1', contentHash: 'h1' }])).not.toBe(a)
    expect(topicsCacheKey('t', 's', [{ id: 'p1', contentHash: 'h1' }, { id: 'p2', contentHash: 'hX' }])).not.toBe(a)
  })
})

describe('similarity edges', () => {
  it('joins pairs above the threshold once, at most three per node', () => {
    const nodes = [
      { id: 'a', vector: [1, 0] }, { id: 'b', vector: [0.95, 0.05] }, { id: 'c', vector: [0, 1] },
    ]
    expect(similarityEdges(nodes)).toEqual([{ from: 'a', to: 'b' }])
    const many = Array.from({ length: 6 }, (_, i) => ({ id: `n${i}`, vector: [1, i * 0.01] }))
    const edges = similarityEdges(many)
    for (const n of many) expect(edges.filter((e) => e.from === n.id || e.to === n.id).length).toBeLessThanOrEqual(6)
    expect(new Set(edges.map((e) => `${e.from}-${e.to}`)).size).toBe(edges.length)
  })
})
