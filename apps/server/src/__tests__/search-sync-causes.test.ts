// A drain that leaves entries behind says why, without naming the people involved.
import { describe, it, expect, vi } from 'vitest'

vi.mock('../db/outbox-lease.js', () => ({
  claimOutboxBatch: async () => [1, 2].map((i) => ({ id: `o${i}`, tenant_id: 't1', page_id: `p${i}`, operation: 'delete' })),
  startOutboxDrainWorker: () => () => {},
}))
vi.mock('../db/pool.js', () => ({ pool: async () => [{ id: 't1' }] }))

// The suite's setup files have already loaded the real modules.
vi.resetModules()
const { runSearchSync } = await import('../search-sync.js')
const { describeFailure } = await import('../search/failure-cause.js')

describe('search:sync failure causes', () => {
  it('reports each distinct cause with how many entries it held back', async () => {
    const driver = {
      ensureIndex: async () => {},
      deleteDoc: async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }) }) },
    }
    const r = await runSearchSync(driver as never)
    expect(r.failed).toBe(2)
    expect([...r.causes]).toEqual([['TypeError fetch failed <- ECONNREFUSED connect refused', 2]])
  })

  it('masks who a permission or mail error is about', () => {
    const line = describeFailure(new Error("tuple 'page:p1#view@user:alice-1234' for alice@example.com refused"))
    expect(line).not.toContain('alice')
    expect(line).toContain('page:p1#view@user:[redacted]')
  })
})
