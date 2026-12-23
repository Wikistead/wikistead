import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, afterAll } from 'vitest'
import IORedis from 'ioredis'
import {
  encodePlaceholderStatePointer, decodePlaceholderStatePointer, deletePlaceholderStatePointer,
} from '../routes/tree-placeholders-pointer.js'
import type { PlaceholderCursorScope } from '../routes/tree-placeholders-cursor.js'

const valkey = new IORedis(TEST_VALKEY_URL)

afterAll(() => {
  valkey.disconnect()
})

const scope = (over: Partial<PlaceholderCursorScope> = {}): PlaceholderCursorScope => ({
  tenantId: 'zzpointer-tenant', subject: 'user:zzpointer-subject', spaceId: 'zzpointer-space', branchParentId: null, ...over,
})

describe('the pointer round-trips and is scope-bound', () => {
  it('a well-formed token round-trips its state under its own scope', async () => {
    const s = scope()
    const token = await encodePlaceholderStatePointer(valkey, { hello: 'world' }, s)
    expect(await decodePlaceholderStatePointer(valkey, token, s)).toEqual({ hello: 'world' })
    await deletePlaceholderStatePointer(valkey, token)
  })

  it('refuses a token minted for another subject', async () => {
    const s = scope()
    const token = await encodePlaceholderStatePointer(valkey, { hello: 'world' }, s)
    expect(await decodePlaceholderStatePointer(valkey, token, scope({ subject: 'user:someone-else' })))
      .toBeUndefined()
    await deletePlaceholderStatePointer(valkey, token)
  })

  it('a token minted for one branch is refused under another', async () => {
    const s = scope()
    const token = await encodePlaceholderStatePointer(valkey, { hello: 'world' }, s)
    expect(await decodePlaceholderStatePointer(valkey, token, scope({ branchParentId: 'some-other-page' })))
      .toBeUndefined()
    await deletePlaceholderStatePointer(valkey, token)
  })

  // Reading the raw record does find the state, so the refusal above comes from the scope check.
  it('refuses because of the scope check, not a missing record', async () => {
    const s = scope()
    const token = await encodePlaceholderStatePointer(valkey, { hello: 'world' }, s)
    const raw = await valkey.get(`phptr:${token}`)
    expect(raw, 'record should exist in Valkey').toBeTruthy()
    expect(JSON.parse(raw!).state, 'state is stored; the scope check refuses')
      .toEqual({ hello: 'world' })
    await deletePlaceholderStatePointer(valkey, token)
  })

  it('decodes missing, expired and undefined tokens to undefined', async () => {
    const s = scope()
    expect(await decodePlaceholderStatePointer(valkey, undefined, s)).toBeUndefined()
    expect(await decodePlaceholderStatePointer(valkey, 'not-a-real-token-at-all', s)).toBeUndefined()
    // An expired or evicted token: minted, then deleted.
    const token = await encodePlaceholderStatePointer(valkey, { hello: 'world' }, s)
    await deletePlaceholderStatePointer(valkey, token)
    expect(await decodePlaceholderStatePointer(valkey, token, s), 'deleted = the same shape as never-minted').toBeUndefined()
  })

  it('decodes a non-JSON record to undefined', async () => {
    const s = scope()
    await valkey.set('phptr:zzpointer-malformed', 'not valid json{{{', 'EX', 60)
    expect(await decodePlaceholderStatePointer(valkey, 'zzpointer-malformed', s)).toBeUndefined()
    await valkey.del('phptr:zzpointer-malformed')
  })

  it('keeps the token length fixed regardless of state size', async () => {
    const s = scope()
    const small = await encodePlaceholderStatePointer(valkey, { frontier: [{ invisibleId: 'a', path: [] }] }, s)
    const huge = await encodePlaceholderStatePointer(
      valkey,
      { frontier: Array.from({ length: 500 }, (_, i) => ({ invisibleId: `id-${i}`, path: Array.from({ length: 8 }, (_, j) => `anc-${i}-${j}`) })) },
      s,
    )
    // The state is stored in Valkey and the token is a random id (`randomBytes(16)`), so its length does
    // not depend on the state, unlike the AES-GCM cursor.
    expect(small.length, 'token lengths should match').toBe(huge.length)
    await deletePlaceholderStatePointer(valkey, small)
    await deletePlaceholderStatePointer(valkey, huge)
  })

  it('keeps the token and updates the state on refresh', async () => {
    const s = scope()
    const token = await encodePlaceholderStatePointer(valkey, { frontier: [{ invisibleId: 'a', path: [] }] }, s)
    const refreshed = await encodePlaceholderStatePointer(valkey, { frontier: [{ invisibleId: 'b', path: [] }] }, s, token)
    expect(refreshed, 'refresh should reuse the key').toBe(token)
    expect(await decodePlaceholderStatePointer(valkey, token, s)).toEqual({ frontier: [{ invisibleId: 'b', path: [] }] })
    await deletePlaceholderStatePointer(valkey, token)
  })

  it('sets a 15-minute TTL on mint and extends it on refresh', async () => {
    const s = scope()
    const token = await encodePlaceholderStatePointer(valkey, { hello: 'world' }, s)
    const ttl1 = await valkey.ttl(`phptr:${token}`)
    expect(ttl1, 'TTL expected').toBeGreaterThan(0)
    expect(ttl1).toBeLessThanOrEqual(900)
    // Shorten the TTL, then refresh: `SET … EX` should restore it to about 900.
    await valkey.expire(`phptr:${token}`, 5)
    await encodePlaceholderStatePointer(valkey, { hello: 'world' }, s, token)
    const ttl2 = await valkey.ttl(`phptr:${token}`)
    expect(ttl2, 'refresh should extend the TTL').toBeGreaterThan(5)
    await deletePlaceholderStatePointer(valkey, token)
  })
})

describe('write failures', () => {
  it('throws when the Valkey SET fails', async () => {
    // A closed client's `set` rejects. `encodePlaceholderStatePointer` must not catch it: an unrecorded
    // state treated as finished would silently truncate the tree.
    const dead = new IORedis(TEST_VALKEY_URL, { lazyConnect: true, maxRetriesPerRequest: 0 })
    await dead.connect()
    dead.disconnect()
    await expect(encodePlaceholderStatePointer(dead, { hello: 'world' }, scope()))
      .rejects.toThrow()
  })
})
