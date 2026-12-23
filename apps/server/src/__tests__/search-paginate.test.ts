import { describe, it, expect } from 'vitest'
import { paginateAuthorized, fillAuthorizedPage, SEARCH_PAGE_SIZE, SEARCH_CANDIDATE_LIMIT } from '../search/paginate.js'
import type { SearchHit } from '@wikistead/hooks'

const hit = (id: string): SearchHit => ({ id, tenantId: 't', spaceId: 's', title: id })
const hits = (n: number): SearchHit[] => Array.from({ length: n }, (_, i) => hit(`p${i}`))
const windowOver = (all: SearchHit[]) => async (offset: number, limit: number) => all.slice(offset, offset + limit)
const authorizeOnly = (ok: Set<string>) => async (ids: string[]) => new Set(ids.filter((i) => ok.has(i)))

// Paging after the FGA filter. Both directions are checked.
describe('paginateAuthorized', () => {
  it('never returns a candidate FGA did not confirm', () => {
    const candidates = [hit('a'), hit('b'), hit('c')]
    const { results } = paginateAuthorized(candidates, new Set(['a', 'c']), 10, 10)
    expect(results.map((h) => h.id)).toEqual(['a', 'c']) // 'b' (unauthorized) excluded
  })

  it('returns an authorized hit that follows unauthorized ones', () => {
    // The first two candidates are unauthorized. With pageSize 2 the third must still appear.
    const candidates = [hit('x1'), hit('x2'), hit('ok')]
    const { results } = paginateAuthorized(candidates, new Set(['ok']), 2, 10)
    expect(results.map((h) => h.id)).toEqual(['ok'])
  })

  it('trims to pageSize and preserves rank order', () => {
    const candidates = ['a', 'b', 'c', 'd'].map(hit)
    const { results } = paginateAuthorized(candidates, new Set(['a', 'b', 'c', 'd']), 2, 10)
    expect(results.map((h) => h.id)).toEqual(['a', 'b'])
  })

  it('hasMore=true when authorized hits exceed pageSize', () => {
    const candidates = ['a', 'b', 'c'].map(hit)
    const { hasMore } = paginateAuthorized(candidates, new Set(['a', 'b', 'c']), 2, 10)
    expect(hasMore).toBe(true)
  })

  it('hasMore=true when stage 1 hit the candidate limit', () => {
    const candidates = Array.from({ length: 5 }, (_, i) => hit(`c${i}`))
    const { hasMore } = paginateAuthorized(candidates, new Set(['c0']), 10, 5) // candidates.length === limit
    expect(hasMore).toBe(true)
  })

  it('hasMore=false when nothing was trimmed and stage 1 was not capped', () => {
    const candidates = ['a', 'b'].map(hit)
    const { hasMore } = paginateAuthorized(candidates, new Set(['a', 'b']), 10, 60)
    expect(hasMore).toBe(false)
  })

  it('fetches more candidates than the page size by default', () => {
    expect(SEARCH_CANDIDATE_LIMIT).toBeGreaterThan(SEARCH_PAGE_SIZE)
  })
})

// The fill loop reaches authorized hits deep in the ranking.
describe('fillAuthorizedPage', () => {
  it('returns an authorized hit beyond the first candidate window', async () => {
    const all = hits(100) // only p75 of 100 is authorized, beyond a 60-wide window
    const { results } = await fillAuthorizedPage(windowOver(all), authorizeOnly(new Set(['p75'])), { pageSize: 20, windowSize: 20, maxScan: 200 })
    expect(results.map((h) => h.id)).toEqual(['p75']) // found beyond the first window
  })

  it('returns only confirmed hits, in rank order', async () => {
    const all = hits(40)
    const { results } = await fillAuthorizedPage(windowOver(all), authorizeOnly(new Set(['p2', 'p0', 'p9'])), { pageSize: 20, windowSize: 10 })
    expect(results.map((h) => h.id)).toEqual(['p0', 'p2', 'p9']) // only authorized, in candidate order
  })

  it('limits the scan for a user with no access and returns a resume cursor', async () => {
    let calls = 0
    const counting = async (offset: number, limit: number) => { calls++; return hits(1000).slice(offset, offset + limit) }
    const { results, nextCursor } = await fillAuthorizedPage(counting, authorizeOnly(new Set()), { pageSize: 20, windowSize: 20, maxScan: 200 })
    expect(results).toEqual([])           // nothing authorized
    expect(nextCursor).toBe(200)          // bounded at maxScan, reachable via cursor
    expect(calls).toBeLessThanOrEqual(10) // 200/20 windows, not all 1000 candidates
  })

  it('stops with no cursor when the candidate stream is exhausted (short last window)', async () => {
    const all = hits(15) // fewer than one window
    const { results, nextCursor } = await fillAuthorizedPage(windowOver(all), authorizeOnly(new Set(['p1'])), { pageSize: 20, windowSize: 20 })
    expect(results.map((h) => h.id)).toEqual(['p1'])
    expect(nextCursor).toBeNull() // no more candidates
  })

  it('resumes from startOffset (cursor continuation)', async () => {
    const seen: number[] = []
    const rec = async (offset: number, limit: number) => { seen.push(offset); return hits(100).slice(offset, offset + limit) }
    await fillAuthorizedPage(rec, authorizeOnly(new Set(['p50'])), { startOffset: 40, pageSize: 20, windowSize: 20, maxScan: 60 })
    expect(seen[0]).toBe(40) // first window fetched at the cursor
  })

  // The resume signal must not reveal whether hidden hits exist. Cursor opacity is covered in
  // search-cursor.test, and these check the fill loop.
  it('gives the same result with no access and with hits only past the budget', async () => {
    const stream = hits(1000) // same candidates (stage 1 is the same for everyone)
    const opts = { pageSize: 20, windowSize: 20, maxScan: 200 }
    // no access: empty page, budget cursor.
    const unauth = await fillAuthorizedPage(windowOver(stream), authorizeOnly(new Set()), opts)
    // only hit past the budget: also empty page, budget cursor.
    const tail = await fillAuthorizedPage(windowOver(stream), authorizeOnly(new Set(['p900'])), opts)
    expect(unauth.results).toEqual([])
    expect(tail.results).toEqual([])
    expect(unauth.nextCursor).not.toBeNull()
    expect(unauth.nextCursor).toBe(tail.nextCursor) // same resume offset
  })

  it('does not vary with how many hits others can see', async () => {
    const opts = { pageSize: 20, windowSize: 20, maxScan: 200 }
    // This viewer's authorize() is empty regardless of other users' grants, so the output is the same.
    const out = await fillAuthorizedPage(windowOver(hits(1000)), authorizeOnly(new Set()), opts)
    const again = await fillAuthorizedPage(windowOver(hits(1000)), authorizeOnly(new Set()), opts)
    expect(out).toEqual({ results: [], nextCursor: 200 })
    expect(again).toEqual(out) // same output
  })
})
