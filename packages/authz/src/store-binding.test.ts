import { describe, it, expect } from 'vitest'
import { decideStoreBinding, describeRefusal, type Witness, type Candidate } from './store-binding.js'

describe('store binding decision table', () => {
  it('adopts a live candidate when there is no binding row', () => {
    const out = decideStoreBinding({
      witness: null,
      candidate: { storeId: 'store-a' },
      candidateIsLive: true,
      witnessStoreIsLive: null,
    })
    expect(out).toEqual({ kind: 'adopt', storeId: 'store-a' })
  })

  it('refuses a missing candidate when there is no binding row, naming the id', () => {
    const out = decideStoreBinding({
      witness: null,
      candidate: { storeId: 'store-a' },
      candidateIsLive: false,
      witnessStoreIsLive: null,
    })
    expect(out).toEqual({ kind: 'refuse', reason: { shape: 'named-candidate-gone', storeId: 'store-a' } })
    expect(describeRefusal((out as { reason: import('./store-binding.js').RefusalReason }).reason)).toContain('store-a')
  })

  it('creates a store when there is no binding row and no candidate', () => {
    const out = decideStoreBinding({
      witness: null,
      candidate: 'none',
      candidateIsLive: null,
      witnessStoreIsLive: null,
    })
    expect(out).toEqual({ kind: 'create' })
  })

  it('proceeds when the binding row names the live candidate', () => {
    const out = decideStoreBinding({
      witness: { storeId: 'store-a' },
      candidate: { storeId: 'store-a' },
      candidateIsLive: true,
      witnessStoreIsLive: true,
    })
    expect(out).toEqual({ kind: 'proceed', storeId: 'store-a' })
  })

  it('refuses when the recorded store is gone', () => {
    const out = decideStoreBinding({
      witness: { storeId: 'store-a' },
      candidate: { storeId: 'store-a' },
      candidateIsLive: false,
      witnessStoreIsLive: false,
    })
    expect(out).toEqual({ kind: 'refuse', reason: { shape: 'witness-store-lost', witnessStoreId: 'store-a' } })
  })

  it('treats no store found by name as the recorded store being lost', () => {
    const out = decideStoreBinding({
      witness: { storeId: 'store-a' },
      candidate: 'none',
      candidateIsLive: null,
      witnessStoreIsLive: null,
    })
    expect(out).toEqual({ kind: 'refuse', reason: { shape: 'witness-store-lost', witnessStoreId: 'store-a' } })
  })

  it('refuses a live candidate that differs from the binding row, naming both', () => {
    const out = decideStoreBinding({
      witness: { storeId: 'store-a' },
      candidate: { storeId: 'store-b' },
      candidateIsLive: true,
      witnessStoreIsLive: null, // never checked: the mismatch alone is disqualifying
    })
    expect(out).toEqual({
      kind: 'refuse',
      reason: { shape: 'witness-mismatch', witnessStoreId: 'store-a', candidateStoreId: 'store-b' },
    })
    const msg = describeRefusal((out as { reason: import('./store-binding.js').RefusalReason }).reason)
    expect(msg).toContain('store-a')
    expect(msg).toContain('store-b')
  })

  it('refuses when the candidate differs and both stores are gone', () => {
    const out = decideStoreBinding({
      witness: { storeId: 'store-a' },
      candidate: { storeId: 'store-b' },
      candidateIsLive: false,
      witnessStoreIsLive: false,
    })
    expect(out).toEqual({
      kind: 'refuse',
      reason: { shape: 'witness-mismatch-both-gone', witnessStoreId: 'store-a', candidateStoreId: 'store-b' },
    })
    const msg = describeRefusal((out as { reason: import('./store-binding.js').RefusalReason }).reason)
    expect(msg).toContain('store-a')
    expect(msg).toContain('store-b')
    expect(msg).toMatch(/absent/i)
  })

  it('refuses a mismatch with a gone candidate whatever state the recorded store is in', () => {
    for (const witnessStoreIsLive of [null, true] as const) {
      const out = decideStoreBinding({
        witness: { storeId: 'store-a' },
        candidate: { storeId: 'store-b' },
        candidateIsLive: false,
        witnessStoreIsLive,
      })
      expect(out.kind, `witnessStoreIsLive=${witnessStoreIsLive}`).toBe('refuse')
    }
  })

  it('adopts or proceeds only on a live candidate consistent with the binding row', () => {
    // Every combination that reaches 'adopt' or 'proceed' must have candidateIsLive === true and
    // the candidate id must be the one returned.
    const witnesses: Witness[] = [null, { storeId: 'store-a' }]
    const candidates: Candidate[] = ['none', { storeId: 'store-a' }, { storeId: 'store-b' }]
    for (const witness of witnesses) {
      for (const candidate of candidates) {
        for (const candidateIsLive of [null, true, false] as const) {
          for (const witnessStoreIsLive of [null, true, false] as const) {
            if (candidate === 'none' && candidateIsLive !== null) continue // not a real combination
            const out = decideStoreBinding({ witness, candidate, candidateIsLive, witnessStoreIsLive })
            if (out.kind === 'adopt' || out.kind === 'proceed') {
              expect(candidateIsLive, JSON.stringify({ witness, candidate })).toBe(true)
              expect(candidate === 'none' ? undefined : candidate.storeId).toBe(out.storeId)
            }
          }
        }
      }
    }
  })
})
