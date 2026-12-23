// The page tree's view-confirm cache (like the title-dictionary cache). Within the TTL the same viewer
// and space need no checks, new pages are checked as a delta, denials stay denied, viewers share nothing,
// tenant invalidation clears it, and a generation change mid-compute refuses the write.
import { describe, it, expect } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import { listPages } from '../routes/pages.js'
import { invalidateTreeConfirmCache, setTreeConfirm, getTreeConfirm } from '../tree-confirm-cache.js'
import { titleDictGeneration, invalidateTitleDictCache } from '../title-dict-cache.js'
import type { TenantDb } from '../db/index.js'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
let tenantSeq = 0

function stubs(pageCount: number, allow: (pageId: string) => boolean) {
  const tenantId = `t-confirmcache-${++tenantSeq}-${Math.random().toString(36).slice(2, 8)}`
  const rows = Array.from({ length: pageCount }, (_, i) => ({
    id: id(i), tenant_id: tenantId, space_id: 'sp1', parent_id: null, title: `P${i}`, position: i,
    created_at: new Date(), updated_at: new Date(), has_unpublished_changes: false, published: true,
    task_done: null, task_total: null,
  }))
  let batches = 0
  const fga = {
    batchCheck: async ({ checks }: { checks: { object: string; correlationId: string }[] }) => {
      batches++
      return { result: checks.map((c) => ({ correlationId: c.correlationId, allowed: allow(c.object.replace(/^page:/, '')) })) }
    },
    read: async () => ({ tuples: [] }), // badges: no private/frozen markers
  } as unknown as OpenFgaClient
  const db = { sql: async () => rows } as unknown as TenantDb
  return { tenantId, rows, fga, db, batchCount: () => batches }
}

describe('the tree confirm cache', () => {
  it('a second open within the TTL asks the checker nothing', async () => {
    const s = stubs(120, () => true)
    const a = await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u' })
    expect(a.length).toBe(120)
    const after = s.batchCount()
    const b = await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u' })
    expect(b.length).toBe(120)
    expect(s.batchCount(), 'no new batches on the cached open').toBe(after)
  })

  it('checks a page the entry never saw as a delta, never assuming it', async () => {
    // The delta has an allowed and a denied page; only the allowed one is admitted.
    const s = stubs(10, (p) => p !== id(9) && p !== id(11))
    await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u' })
    s.rows.push({ ...s.rows[0]!, id: id(10) }, { ...s.rows[0]!, id: id(11) })
    const before = s.batchCount()
    const b = await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u' })
    // The cheap pass asks 3 more relations before `view`. With `allow` for everything neither new id
    // settles early, so all 4 passes run. The delta is still checked once.
    expect(s.batchCount(), 'the delta was checked').toBe(before + 4)
    expect(b.some((p) => p.id === id(10)), 'an allowed new page appears').toBe(true)
    expect(b.some((p) => p.id === id(11)), 'denied new page stays out').toBe(false)
    expect(b.some((p) => p.id === id(9)), 'a cached deny stays hidden').toBe(false)
  })

  it('does not cache guest (share link) results', async () => {
    // Share-link revokes do not go through the reindex outbox, so a cached guest tree would outlive the
    // revoke. Guests bypass the cache, so a revoke between two calls applies at once.
    let revoked = false
    const s = stubs(12, () => !revoked)
    const guest = { spaceId: 'sp1', subject: 'share_link:g1' }
    const a = await listPages(s.db, s.fga, guest)
    expect(a.length).toBe(12)
    const after = s.batchCount()
    revoked = true // the tuple is gone, and the next call must see it
    const b = await listPages(s.db, s.fga, guest)
    expect(s.batchCount(), 'the guest went to FGA again (no cache)').toBeGreaterThan(after)
    expect(b.length, 'revoke should apply at once').toBe(0)
  })

  it('a different viewer shares nothing', async () => {
    const s = stubs(20, () => true)
    await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u1' })
    const before = s.batchCount()
    await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u2' })
    expect(s.batchCount(), 'the other viewer recomputed').toBeGreaterThan(before)
  })

  it('the tenant invalidation drops the entry', async () => {
    const s = stubs(20, () => true)
    await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u' })
    invalidateTreeConfirmCache(s.tenantId)
    const before = s.batchCount()
    await listPages(s.db, s.fga, { spaceId: 'sp1', subject: 'user:u' })
    expect(s.batchCount(), 'recomputed after the signal').toBeGreaterThan(before)
  })

  it('refuses the write when the generation changes mid-compute', () => {
    const t = `t-gen-${Math.random().toString(36).slice(2, 8)}`
    const genBefore = titleDictGeneration(t)
    invalidateTitleDictCache(t) // invalidated after the compute started
    setTreeConfirm(t, 'user:u', 'sp1', new Map([[id(1), true]]), Date.now(), genBefore)
    expect(getTreeConfirm(t, 'user:u', 'sp1'), 'stale write should be refused').toBeUndefined()
  })
})
