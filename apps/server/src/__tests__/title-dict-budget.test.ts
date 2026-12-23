// Behind the vite proxy the socket-close abort does not fire, hence the time budget.
import { describe, it, expect } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import { getTitleDictionary } from '../routes/pages.js'
import type { TenantDb } from '../db/index.js'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function stubs(opts: { total: number; batchDelayMs?: number; allow?: (pageId: string) => boolean }) {
  const all = Array.from({ length: opts.total }, (_, i) => ({ id: id(i), title: `Page ${i}` }))
  const allow = opts.allow ?? (() => true)
  let batches = 0
  const fga = {
    listObjects: async () => ({ objects: all.map((r) => `page:${r.id}`) }),
    batchCheck: async ({ checks }: { checks: { object: string; correlationId: string }[] }) => {
      batches++
      if (opts.batchDelayMs) await new Promise((r) => setTimeout(r, opts.batchDelayMs))
      return { result: checks.map((c) => ({ correlationId: c.correlationId, allowed: allow(c.object.replace(/^page:/, '')) })) }
    },
  } as unknown as OpenFgaClient
  const sql = async (strings: TemplateStringsArray, ...vals: unknown[]) => {
    if (strings.join('').includes('ANY(')) {
      const set = new Set(vals[0] as string[])
      return all.filter((r) => set.has(r.id))
    }
    return all.slice(0, vals[vals.length - 1] as number)
  }
  return { fga, db: { sql } as unknown as TenantDb, batchCount: () => batches }
}

describe('dictionary confirm budget', () => {
  it('returns only confirmed entries and sets degraded when the budget is spent', async () => {
    // 600 ids = 3 chunks of 200, and each chunk takes about 60ms. The budget is checked between chunks, so
    // 50ms allows one chunk and the other 400 ids must be absent.
    const s = stubs({ total: 600, batchDelayMs: 60 })
    const r = await getTitleDictionary(s.db, s.fga, { subject: 'user:u', budgetMs: 50 })
    expect(r.degraded, 'should be degraded').toBe(true)
    expect(r.entries.length, 'only the first chunk expected').toBe(200)
    expect(r.entries.some((e) => e.id === id(450)), 'an unreached id is absent, never allowed by default').toBe(false)
    // The cheap pass asks 3 more relations per id before `view`. With `allow` for everything none settle
    // early, so each batch also runs the `view` pass. That does not affect the budget behaviour.
    expect(s.batchCount(), 'the checker stopped being asked').toBeLessThanOrEqual(4 * 8)
  })

  it('within budget nothing changes, with complete entries and no degraded flag', async () => {
    const s = stubs({ total: 300 })
    const r = await getTitleDictionary(s.db, s.fga, { subject: 'user:u' })
    expect(r.entries.length).toBe(300)
    expect(r.degraded).toBeUndefined()
  })

  it('keeps denied ids denied within a confirmed slice', async () => {
    const s = stubs({ total: 300, allow: (p) => p !== id(5) })
    const r = await getTitleDictionary(s.db, s.fga, { subject: 'user:u' })
    expect(r.entries.some((e) => e.id === id(5))).toBe(false)
    expect(r.entries.length).toBe(299)
  })
})
