// ListObjects stops silently at 1000, so a `capped` flag based on DB row counts would claim completeness
// while titles are missing.
import { describe, it, expect } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import { getTitleDictionary } from '../routes/pages.js'
import type { TenantDb } from '../db/index.js'

const FLOOR = 1000
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

// `total` pages, newest first. The ListObjects stub returns the first `listed` (OpenFGA's silent cut);
// the BatchCheck stub allows exactly `viewable`.
function stubs(opts: { total: number; listed: number; viewable: (pageId: string) => boolean }) {
  const all = Array.from({ length: opts.total }, (_, i) => ({ id: id(i), title: `Page ${i}` }))
  const sqlCalls: string[] = []
  const fga = {
    listObjects: async () => ({ objects: all.slice(0, opts.listed).map((r) => `page:${r.id}`) }),
    batchCheck: async ({ checks }: { checks: { object: string; correlationId: string }[] }) => ({
      result: checks.map((c) => ({ correlationId: c.correlationId, allowed: opts.viewable(c.object.replace(/^page:/, '')) })),
    }),
  } as unknown as OpenFgaClient
  const sql = async (strings: TemplateStringsArray, ...vals: unknown[]) => {
    sqlCalls.push(strings.join('?'))
    if (strings.join('').includes('ANY(')) {
      const ids = vals[0] as string[]
      const set = new Set(ids)
      return all.filter((r) => set.has(r.id))
    }
    const limit = vals[vals.length - 1] as number
    return all.slice(0, limit)
  }
  return { fga, db: { sql } as unknown as TenantDb, sqlCalls, all }
}

describe('ListObjects truncation', () => {
  it('returns titles beyond the ListObjects limit', async () => {
    const s = stubs({ total: 1500, listed: FLOOR, viewable: () => true })
    const { entries, capped } = await getTitleDictionary(s.db, s.fga, { subject: 'user:big-admin' })
    // Without the fallback: 1000 entries, capped:false, and 500 titles missing.
    expect(entries.length, 'titles beyond the limit expected').toBe(1500)
    expect(entries.some((e) => e.id === id(1400)), 'a page the cut dropped is back').toBe(true)
    expect(capped, 'should not be capped').toBe(false)
  })

  it('excludes unviewable candidates in the fallback', async () => {
    // The DB candidates include pages this viewer cannot view, and filterAuthorized must remove them.
    const s = stubs({ total: 1200, listed: FLOOR, viewable: (p) => p !== id(3) && p !== id(1100) })
    const { entries } = await getTitleDictionary(s.db, s.fga, { subject: 'user:member' })
    expect(entries.length).toBe(1198)
    expect(entries.some((e) => e.id === id(3)), 'a denied page inside the old window stays out').toBe(false)
    expect(entries.some((e) => e.id === id(1100)), 'a denied page beyond the old window stays out').toBe(false)
  })

  it('sets capped when the dictionary window overflows', async () => {
    const s = stubs({ total: 2600, listed: FLOOR, viewable: () => true })
    const { entries, capped } = await getTitleDictionary(s.db, s.fga, { subject: 'user:big-admin' })
    expect(capped, 'should be capped').toBe(true)
    expect(entries.length).toBe(2000)
  })

  it('queries only the ListObjects ids when under the limit', async () => {
    // A low-privilege member of a large tenant has their few pages found by id, however old.
    const s = stubs({ total: 1500, listed: 7, viewable: () => true })
    const { entries, capped } = await getTitleDictionary(s.db, s.fga, { subject: 'user:small-member' })
    expect(entries.length).toBe(7)
    expect(capped).toBe(false)
    expect(s.sqlCalls.length).toBe(1)
    expect(s.sqlCalls[0], 'query should filter by the listed ids').toContain('ANY(')
  })
})
