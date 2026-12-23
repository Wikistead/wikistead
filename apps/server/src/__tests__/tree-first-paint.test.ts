// The partial first paint confirms only the first N ids instead of the whole space. Checks: only N ids
// are checked and badge reads are skipped, denied ids are dropped without replacement, "first N" follows
// display (DFS) order, the partial result is not cached, and a warm full cache answers with the full tree.
import { describe, it, expect } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import { listPages } from '../routes/pages.js'
import type { TenantDb } from '../db/index.js'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
let seq = 0

function stubs(rows: { id: string; parent: string | null; pos: number }[], allow: (pageId: string) => boolean) {
  const tenantId = `t-firstpaint-${++seq}-${Math.random().toString(36).slice(2, 8)}`
  const fullRows = rows.map((r, i) => ({
    id: r.id, tenant_id: tenantId, space_id: 'sp1', parent_id: r.parent, title: `P${i}`, position: r.pos,
    created_at: new Date(2026, 0, 1, 0, 0, i), updated_at: new Date(), has_unpublished_changes: false, published: true,
    task_done: null, task_total: null,
  }))
  const checkedBatches: string[][] = []
  let reads = 0
  const fga = {
    batchCheck: async ({ checks }: { checks: { object: string; correlationId: string }[] }) => {
      checkedBatches.push(checks.map((c) => c.object.replace(/^page:/, '')))
      return { result: checks.map((c) => ({ correlationId: c.correlationId, allowed: allow(c.object.replace(/^page:/, '')) })) }
    },
    read: async () => { reads++; return { tuples: [] } },
  } as unknown as OpenFgaClient
  const db = { sql: async () => fullRows } as unknown as TenantDb
  return { fga, db, checkedBatches, checkedIds: () => checkedBatches.flat(), readCount: () => reads }
}

const flat = (n: number) => Array.from({ length: n }, (_, i) => ({ id: id(i), parent: null, pos: i }))

describe('the partial first paint (firstN)', () => {
  it('confirms only the first N and skips the badge reads entirely', async () => {
    const s = stubs(flat(120), () => true)
    const out = await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u', firstN: 10 })
    expect(out).toHaveLength(10)
    // The cheap pass asks 3 more relations per id before `view`. With `allow` for everything nothing
    // settles early, so each id is checked 4 times. The whole space would be 120.
    expect(s.checkedIds(), 'exactly the window was asked, not the space').toHaveLength(4 * 10)
    expect(s.readCount(), 'badges are deferred to the full response').toBe(0)
    expect(out.every((p) => p.private === false && p.frozen === null)).toBe(true)
  })

  it('drops a denied id without replacing it', async () => {
    const s = stubs(flat(50), (p) => p !== id(3))
    const out = await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u', firstN: 5 })
    expect(out.map((p) => p.id)).toEqual([id(0), id(1), id(2), id(4)]) // 4 rows, with no sixth id added
    // 4 passes (3 cheap + `view`) over the same 5-id window, as above.
    expect(s.checkedIds()).toHaveLength(4 * 5)
  })

  it('takes the first N in display order, with children after their parent', async () => {
    const rows = [
      { id: id(0), parent: null, pos: 0 },
      { id: id(1), parent: id(0), pos: 0 }, // child of the first root
      { id: id(2), parent: null, pos: 1 },
      { id: id(3), parent: id(2), pos: 0 },
    ]
    const s = stubs(rows, () => true)
    const out = await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u', firstN: 2 })
    // `checkedIds()` flattens 4 passes over the same order, so check order within the first one (view_base).
    expect(s.checkedBatches[0], 'root then its child').toEqual([id(0), id(1)])
    expect(out.map((p) => p.id)).toEqual([id(0), id(1)])
  })

  it('does not cache the partial result', async () => {
    const s = stubs(flat(30), () => true)
    await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u', firstN: 5 })
    await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u' })
    expect(s.checkedBatches[0], 'partial window').toHaveLength(5)
    // Each `listPages` call runs 4 passes: partial 5×4=20 plus full 30×4=120 = 140. The full call
    // confirms all 30 ids itself.
    expect(s.checkedIds().length, 'partial result was not cached as the full set').toBe(4 * 5 + 4 * 30)
  })

  it('returns the full tree from a warm cache without new checks', async () => {
    const s = stubs(flat(30), () => true)
    await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u' }) // primes the cache
    const before = s.checkedIds().length
    const out = await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u', firstN: 5 })
    expect(out, 'whole tree expected').toHaveLength(30)
    expect(s.checkedIds().length, 'no new checks').toBe(before)
  })
})
