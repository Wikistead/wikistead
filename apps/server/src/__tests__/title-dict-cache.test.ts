import { describe, it, expect, beforeEach } from 'vitest'
import {
  getCachedTitleDict, setCachedTitleDict, invalidateTitleDictCache, clearTitleDictCache, titleDictGeneration,
  beginTitleDictFill, endTitleDictFill,
} from '../title-dict-cache.js'

// The title dictionary is cached for a few seconds because confirming it takes about 1.3s on a large
// space and clients refetch every 30s. Entries must never be shared between principals. These check the
// separation, the expiry, and that tenant-wide invalidation clears every viewer's entry.
const dict = (...titles: string[]) => ({ entries: titles.map((t, i) => ({ id: `p${i}`, title: t })), capped: false })

describe('title-dictionary cache', () => {
  beforeEach(() => clearTitleDictCache())

  it('never serves one viewer another viewer titles', () => {
    setCachedTitleDict('t1', 'user:alice', dict('Alice private page'))
    expect(getCachedTitleDict('t1', 'user:bob'), 'bob should not get alice\'s entry').toBeUndefined()
    setCachedTitleDict('t1', 'user:bob', dict('Bob page'))
    expect(getCachedTitleDict('t1', 'user:alice')!.entries[0]!.title).toBe('Alice private page')
    expect(getCachedTitleDict('t1', 'user:bob')!.entries[0]!.title).toBe('Bob page')
  })

  it('never crosses a tenant boundary, even for the same subject string', () => {
    // the same sub can be a member of two tenants, and the cache lives in one process for all of them
    setCachedTitleDict('t1', 'user:alice', dict('Tenant one page'))
    expect(getCachedTitleDict('t2', 'user:alice')).toBeUndefined()
  })

  it('a guest link is its own principal', () => {
    setCachedTitleDict('t1', 'user:alice', dict('Member page'))
    expect(getCachedTitleDict('t1', 'share_link:abc')).toBeUndefined()
  })

  it('expires on its own', () => {
    const t0 = 1_000_000
    setCachedTitleDict('t1', 'user:alice', dict('X'), t0)
    expect(getCachedTitleDict('t1', 'user:alice', t0 + 1_000), 'within the TTL').toBeDefined()
    expect(getCachedTitleDict('t1', 'user:alice', t0 + 60_000), 'after the TTL').toBeUndefined()
  })

  it('drops every viewer in the invalidated tenant and no one else', () => {
    setCachedTitleDict('t1', 'user:alice', dict('A'))
    setCachedTitleDict('t1', 'user:bob', dict('B'))
    setCachedTitleDict('t2', 'user:carol', dict('C'))
    invalidateTitleDictCache('t1')
    expect(getCachedTitleDict('t1', 'user:alice'), 'alice should be dropped').toBeUndefined()
    expect(getCachedTitleDict('t1', 'user:bob'), 'bob should be dropped too').toBeUndefined()
    expect(getCachedTitleDict('t2', 'user:carol'), 'other tenant should be untouched').toBeDefined()
  })

  it('does not drop a tenant whose id starts with the invalidated id', () => {
    setCachedTitleDict('t1', 'user:alice', dict('A'))
    setCachedTitleDict('t10', 'user:alice', dict('B'))
    invalidateTitleDictCache('t1')
    expect(getCachedTitleDict('t1', 'user:alice')).toBeUndefined()
    expect(getCachedTitleDict('t10', 'user:alice'), 't10 should be untouched').toBeDefined()
  })

  // A dictionary takes about 1.3s to compute, so a revoke can arrive mid-computation. The stale result
  // must not be written after the clear, or it would serve the revoked title for another TTL.
  it('refuses a value computed before an invalidation that landed mid-flight', () => {
    const seen = titleDictGeneration('t1')      // what a request reads before it starts computing
    invalidateTitleDictCache('t1')              // a revoke arrives while it is still computing
    setCachedTitleDict('t1', 'user:alice', dict('Revoked page'), Date.now(), seen)
    expect(getCachedTitleDict('t1', 'user:alice'), 'stale value should not be cached').toBeUndefined()
  })

  it('caches a value computed after the invalidation', () => {
    invalidateTitleDictCache('t1')
    const seen = titleDictGeneration('t1')      // read after the revoke
    setCachedTitleDict('t1', 'user:alice', dict('Still visible'), Date.now(), seen)
    expect(getCachedTitleDict('t1', 'user:alice')).toBeDefined()
  })

  it('tracks the generation per tenant', () => {
    const seen = titleDictGeneration('t1')
    invalidateTitleDictCache('t2')
    setCachedTitleDict('t1', 'user:alice', dict('Fine'), Date.now(), seen)
    expect(getCachedTitleDict('t1', 'user:alice')).toBeDefined()
  })

  it('evicts old entries to stay bounded', () => {
    for (let i = 0; i < 600; i++) setCachedTitleDict('t1', `user:u${i}`, dict(`P${i}`))
    // the oldest were evicted and the newest are still there
    expect(getCachedTitleDict('t1', 'user:u0')).toBeUndefined()
    expect(getCachedTitleDict('t1', 'user:u599')).toBeDefined()
  })
})

// The background fill is single-flight, so cold requests do not each start a multi-second confirm.
describe('fill single-flight', () => {
  beforeEach(() => clearTitleDictCache())

  it('allows one fill per tenant and subject until it finishes', () => {
    expect(beginTitleDictFill('t1', 'user:a'), 'first miss starts the fill').toBe(true)
    expect(beginTitleDictFill('t1', 'user:a'), 'second miss should not start another').toBe(false)
    expect(beginTitleDictFill('t1', 'user:b'), 'another viewer fills independently').toBe(true)
    expect(beginTitleDictFill('t2', 'user:a'), 'another tenant fills independently').toBe(true)
    endTitleDictFill('t1', 'user:a')
    expect(beginTitleDictFill('t1', 'user:a'), 'finishing should allow the next fill').toBe(true)
  })
})
