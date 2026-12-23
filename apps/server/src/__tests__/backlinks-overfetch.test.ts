// Over-fetch, filter by view in rank order, stop at the cap, so non-viewable rows ahead in rank do not
// push viewable ones out. backlinks.test.ts covers the Postgres path.
import { describe, it, expect } from 'vitest'
import { getBacklinks, getListResults } from '../routes/pages.js'

const DISPLAY_N = 200

// A fake OpenFGA where `page:<id>` is viewable iff `viewable(id)`. `calls` records one entry per
// round trip (single check or batch). The first check is the target or parent check.
function fakeFga(viewable: (id: string) => boolean) {
  const calls: string[] = []
  const fga = {
    check: async (req: { object: string }) => {
      const id = req.object.replace(/^page:/, '')
      calls.push(id)
      return { allowed: viewable(id) }
    },
    batchCheck: async ({ checks }: { checks: { object: string; correlationId: string }[] }) => {
      calls.push(`batch:${checks.length}`)
      return { result: checks.map((c) => ({ correlationId: c.correlationId, allowed: viewable(c.object.replace(/^page:/, '')) })) }
    },
  } as never
  return { fga, calls }
}

// A fake db returning the given rows for the single tagged-template query getBacklinks/children run.
function fakeDb(rows: unknown[]) {
  return { sql: async () => rows } as never
}

describe('getBacklinks over-fetch, rank-drop and top-N', () => {
  const target = 'T'
  // Every row links /p/T; rank is array order.
  const rowsAllViewable = Array.from({ length: 250 }, (_, i) => ({ id: `p${i}`, title: `P${i}`, published_md: `/p/${target}` }))

  it('returns the top DISPLAY_N by rank when more are viewable', async () => {
    const { fga, calls } = fakeFga(() => true)
    const out = await getBacklinks(fakeDb(rowsAllViewable), fga, { pageId: target, subject: 'user:u' })
    expect(out.length).toBe(DISPLAY_N)
    expect(out[0]!.id).toBe('p0') // rank order preserved
    expect(out[DISPLAY_N - 1]!.id).toBe(`p${DISPLAY_N - 1}`)
    // A few batches cover all 250 candidates. This fixture answers every relation
    // the same way, so the fast pass never settles anything (the worst case: 3 + 1 batches per chunk).
    expect(calls.filter((c) => !c.startsWith('batch:')).length, 'one single check: the target gate').toBe(1)
    expect(calls.length, 'and a few batches, not one question per candidate').toBeLessThan(25)
    expect(calls.some((c) => c.startsWith('batch:')), 'the confirm really was batched').toBe(true)
  })

  it('returns 200 viewable hits when 60 non-viewable rows rank ahead of them', async () => {
    // `LIMIT 200` then filtering would return about 140.
    const rows = [
      ...Array.from({ length: 60 }, (_, i) => ({ id: `hidden${i}`, title: `H${i}`, published_md: `/p/${target}` })),
      ...Array.from({ length: 200 }, (_, i) => ({ id: `ok${i}`, title: `OK${i}`, published_md: `/p/${target}` })),
    ]
    const { fga } = fakeFga((id) => id === target || id.startsWith('ok'))
    const out = await getBacklinks(fakeDb(rows), fga, { pageId: target, subject: 'user:u' })
    expect(out.length).toBe(DISPLAY_N)
    expect(out.every((l) => l.id.startsWith('ok'))).toBe(true)
  })

  it('returns 404 for a non-viewable target before fetching', async () => {
    const { fga } = fakeFga(() => false)
    await expect(getBacklinks(fakeDb(rowsAllViewable), fga, { pageId: target, subject: 'user:u' }))
      .rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('getListResults children over-fetch and top-N', () => {
  const parent = 'PARENT'
  it('returns top DISPLAY_N viewable children by rank and early-exits the view loop', async () => {
    // 250 direct children with the recursive query's columns, in position order.
    const rows = Array.from({ length: 250 }, (_, i) => ({ id: `c${i}`, title: `C${i}`, parent_id: parent, published: true, position: i, depth: 1 }))
    const { fga, calls } = fakeFga(() => true)
    const out = await getListResults(fakeDb(rows), fga, { pageId: parent, name: 'children', body: '', subject: 'user:u' })
    expect(out.length).toBe(DISPLAY_N)
    expect(out[0]).toMatchObject({ id: 'c0', depth: 0 }) // depth relative to the result tree
    expect(calls.length).toBe(1 + DISPLAY_N) // parent check + DISPLAY_N child checks, then stops
  })
})
