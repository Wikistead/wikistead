import { describe, it, expect, afterEach } from 'vitest'
import { fetchOpenDocumentCount, tenantMaxOpenDocs } from '../collab-doccount.js'

function fakeValkey(podsListening: number) {
  let messageCb: ((channel: string, msg: string) => void) | undefined
  const sub = {
    subscribe: async () => {},
    on: (event: string, cb: (channel: string, msg: string) => void) => {
      if (event === 'message') messageCb = cb
    },
    disconnect: () => {},
  }
  const valkey = {
    duplicate: () => sub,
    publish: async () => podsListening,
  }
  return {
    valkey,
    emit: (count: number) => messageCb?.('wks:doccount-ack:x', JSON.stringify({ count })),
    // The message callback runs outside fetchOpenDocumentCount's try/catch, so the handler must
    // guard its own JSON.parse.
    emitRaw: (raw: string) => messageCb?.('wks:doccount-ack:x', raw),
  }
}

// The message handler is registered after subscribe() and publish() resolve, so flush first or
// emitted acks are dropped.
const flush = () => new Promise((r) => setTimeout(r, 0))

describe('fetchOpenDocumentCount', () => {
  it('returns null when no pod is subscribed', async () => {
    const { valkey } = fakeValkey(0)
    await expect(fetchOpenDocumentCount(valkey as never, 'tenant_dev')).resolves.toBeNull()
  })

  it('sums every pod\'s ack once all of them have answered', async () => {
    const { valkey, emit } = fakeValkey(3)
    const p = fetchOpenDocumentCount(valkey as never, 'tenant_dev', { timeoutMs: 500 })
    await flush()
    emit(2)
    emit(5)
    emit(0)
    await expect(p).resolves.toBe(7)
  })

  it('returns null instead of a partial sum when acks are missing', async () => {
    const { valkey, emit } = fakeValkey(3)
    const p = fetchOpenDocumentCount(valkey as never, 'tenant_dev', { timeoutMs: 30 })
    await flush()
    emit(4)
    emit(9) // 2 of 3 pods
    const result = await p
    expect(result, 'no partial count').toBeNull()
  })

  it('returns null when no pod answers', async () => {
    const { valkey } = fakeValkey(2)
    const p = fetchOpenDocumentCount(valkey as never, 'tenant_dev', { timeoutMs: 30 })
    await expect(p).resolves.toBeNull()
  })

  it('ignores a non-JSON ack without throwing', async () => {
    const { valkey, emitRaw, emit } = fakeValkey(2)
    const p = fetchOpenDocumentCount(valkey as never, 'tenant_dev', { timeoutMs: 200 })
    await flush()
    expect(() => emitRaw('not json at all {{{')).not.toThrow()
    emit(5)
    // only one valid ack of two
    await expect(p).resolves.toBeNull()
  })

  it('ignores a non-numeric count', async () => {
    const { valkey, emitRaw, emit } = fakeValkey(2)
    const p = fetchOpenDocumentCount(valkey as never, 'tenant_dev', { timeoutMs: 200 })
    await flush()
    emitRaw(JSON.stringify({ count: 'not-a-number' }))
    emit(5)
    await expect(p).resolves.toBeNull()
  })

  it('completes the round when a valid ack follows a malformed one', async () => {
    const { valkey, emitRaw, emit } = fakeValkey(2)
    const p = fetchOpenDocumentCount(valkey as never, 'tenant_dev', { timeoutMs: 500 })
    await flush()
    emitRaw('garbage')
    emit(3)
    emit(4)
    await expect(p).resolves.toBe(7)
  })

  it('returns null on a Valkey error', async () => {
    const valkey = {
      duplicate: () => ({ subscribe: async () => { throw new Error('valkey down') }, on: () => {}, disconnect: () => {} }),
      publish: async () => { throw new Error('valkey down') },
    }
    await expect(fetchOpenDocumentCount(valkey as never, 'tenant_dev')).resolves.toBeNull()
  })

  it('always disconnects its dedicated subscriber, success or failure', async () => {
    let disconnected = false
    const { valkey: base } = fakeValkey(1)
    const valkey = {
      ...base,
      duplicate: () => ({ ...(base.duplicate() as object), disconnect: () => { disconnected = true } }),
    }
    // times out with no ack
    await fetchOpenDocumentCount(valkey as never, 'tenant_dev', { timeoutMs: 20 })
    expect(disconnected).toBe(true)
  })
})

describe("tenantMaxOpenDocs() (server copy of the collab validator)", () => {
  const original = process.env.TENANT_MAX_OPEN_DOCS
  afterEach(() => {
    if (original === undefined) delete process.env.TENANT_MAX_OPEN_DOCS
    else process.env.TENANT_MAX_OPEN_DOCS = original
  })
  it('accepts a positive safe integer', () => {
    process.env.TENANT_MAX_OPEN_DOCS = '7'
    expect(tenantMaxOpenDocs()).toBe(7)
  })
  it('rejects 1e20, which is not a safe integer', () => {
    process.env.TENANT_MAX_OPEN_DOCS = '1e20'
    expect(tenantMaxOpenDocs()).toBeNull()
  })
  it('returns null when unset', () => {
    delete process.env.TENANT_MAX_OPEN_DOCS
    expect(tenantMaxOpenDocs()).toBeNull()
  })
})
