// CJK search in page bodies, with snippets, against real Meilisearch and OpenFGA. A matching page
// the user cannot view leaks nothing: no id, title, body or snippet.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/driver.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import type { SearchDoc } from '@wikistead/types'

const driver = new LogicalSearchDriver()
let tenant: Tenant
let app: FastifyInstance

// Test doc ids (cleaned up afterwards).
const HIT = 'cjk-hit-1' // authorized, body has the CJK phrase
const ENG = 'cjk-eng-1' // English body
const MIX = 'cjk-mix-1' // English and Japanese body
const STALE = 'cjk-stale-1' // in viewerUsers but no OpenFGA grant: dropped by the second stage

function doc(over: Partial<SearchDoc> & Pick<SearchDoc, 'id' | 'body'>): SearchDoc {
  return {
    tenantId: tenant.id, spaceId: 'demo_space', title: 'untitled',
    viewerUsers: ['user:dev-user'], viewerGroups: [], isPublic: false, updatedAt: Date.now(),
    ...over,
  }
}

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  await driver.ensureIndex() // title + body searchable
  app = await buildApp()
  await app.ready()

  // upsertDoc waits for the indexing task.
  await driver.upsertDoc(doc({ id: HIT, title: '行政ページ', body: '東京都庁は新宿にある。まとめwikiのテスト。' }))
  await driver.upsertDoc(doc({ id: ENG, title: 'english', body: 'the quick brown fox jumps over the lazy dog' }))
  await driver.upsertDoc(doc({ id: MIX, title: 'mixed', body: 'this page is about ramen 東京 style noodles' }))
  await driver.upsertDoc(doc({ id: STALE, title: 'SECRETTITLE秘密', body: '機密SENSITIVE 東京都庁 のメモ' }))

  // dev-user may view every doc except the stale one.
  await writeTuples(fgaClient, [
    { user: 'user:dev-user', relation: 'view_direct', object: `page:${HIT}` },
    { user: 'user:dev-user', relation: 'view_direct', object: `page:${ENG}` },
    { user: 'user:dev-user', relation: 'view_direct', object: `page:${MIX}` },
  ])
})

afterAll(async () => {
  for (const id of [HIT, ENG, MIX, STALE]) await driver.deleteDoc(id).catch(() => {})
  await deleteTuples(fgaClient, [
    { user: 'user:dev-user', relation: 'view_direct', object: `page:${HIT}` },
    { user: 'user:dev-user', relation: 'view_direct', object: `page:${ENG}` },
    { user: 'user:dev-user', relation: 'view_direct', object: `page:${MIX}` },
  ]).catch(() => {})
  await app.close()
  await pool.end()
})

const stage1 = (q: string) => driver.search({ tenantId: tenant.id, userId: 'dev-user', groups: [], q })

// ── In-body CJK match ─────────────────────────────────────────────────────────
describe('CJK in-body match', () => {
  it('"東京都" matches a page whose body contains "東京都庁"', async () => {
    const hits = await stage1('東京都')
    expect(hits.some((h) => h.id === HIT)).toBe(true)
  })
  it('matches the mid-text Japanese keywords 都庁 / 新宿 / まとめ', async () => {
    for (const q of ['都庁', '新宿', 'まとめ']) {
      expect((await stage1(q)).some((h) => h.id === HIT), `query ${q}`).toBe(true)
    }
  })
})

// ── Body snippet ───────────────────────────────────────────────────────────────
describe('body snippet', () => {
  it('returns a plain-text snippet containing the matched Japanese term', async () => {
    const hit = (await stage1('都庁')).find((h) => h.id === HIT)
    expect(hit?.snippet).toBeTruthy()
    expect(hit!.snippet).toContain('都庁')
    expect(hit!.snippet).not.toContain('<em>') // plain text, no highlight markup
  })
})

// ── English and mixed-language bodies ─────────────────────────────────────────
describe('non-CJK search', () => {
  it('english body still matches an english query', async () => {
    expect((await stage1('brown')).some((h) => h.id === ENG)).toBe(true)
  })
  it('a mixed English/Japanese body matches in both languages', async () => {
    expect((await stage1('ramen')).some((h) => h.id === MIX)).toBe(true)
    expect((await stage1('東京')).some((h) => h.id === MIX)).toBe(true)
  })
})

// ── Permission check ──────────────────────────────────────────────────────────
describe('unauthorized CJK match', () => {
  it('drops a matching doc the user cannot view, with no id, title, body or snippet', async () => {
    // The index alone would return it (viewerUsers contains dev-user and the body matches).
    expect((await stage1('東京都庁')).some((h) => h.id === STALE)).toBe(true)

    // The route checks OpenFGA and must not return it or any of its text.
    const res = await app.inject({
      method: 'GET', url: '/search?q=' + encodeURIComponent('東京都庁'),
      headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' },
    })
    expect(res.statusCode).toBe(200)
    const hits = (res.json() as { results: { id: string }[] }).results
    expect(hits.some((h) => h.id === STALE)).toBe(false)
    expect(hits.some((h) => h.id === HIT)).toBe(true) // the authorized one still returns

    // None of its text appears anywhere in the response.
    const raw = res.payload
    expect(raw).not.toContain('SECRETTITLE秘密')
    expect(raw).not.toContain('機密SENSITIVE')
    expect(raw).not.toContain(STALE)
  })
})
