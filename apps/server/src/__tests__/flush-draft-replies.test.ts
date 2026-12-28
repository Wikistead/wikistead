// Before a publish every collab server is asked to save the live draft, and only one of them holds the
// page. The others reply at once, so going on after the first reply published the text of a moment ago.
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import type IORedis from 'ioredis'
import { flushDraft } from '../collab-flush.js'

// A Valkey whose collab servers reply after the given delays (ms). `null` never replies.
function valkeyWith(delays: (number | null)[]) {
  const sub = Object.assign(new EventEmitter(), { subscribe: async () => 1, disconnect: () => { state.closed = true } })
  const state = { replied: 0, closed: false }
  const valkey = {
    duplicate: () => sub,
    publish: async () => {
      for (const ms of delays) {
        if (ms === null) continue
        const reply = () => { state.replied++; sub.emit('message', 'ack', '1') }
        if (ms === 0) reply() // even before the request's own answer is back
        else setTimeout(reply, ms)
      }
      return delays.length
    },
  }
  return { valkey: valkey as unknown as IORedis, state }
}

describe('flushDraft', () => {
  it('waits for the server that holds the page, not for the first reply', async () => {
    for (const delays of [[5, 60], [0, 60], [60, 5]]) {
      const { valkey, state } = valkeyWith(delays)
      await flushDraft(valkey, 'doc')
      expect(state, String(delays)).toEqual({ replied: 2, closed: true })
    }
  })

  it('goes on at once when every reply is in, or when no server is running', async () => {
    for (const delays of [[0, 0], [0], []]) {
      const { valkey } = valkeyWith(delays)
      const start = Date.now()
      await flushDraft(valkey, 'doc', { timeoutMs: 3000 })
      expect(Date.now() - start, `${delays.length} servers`).toBeLessThan(1000)
    }
  })

  it('gives up on a silent server after the timeout, and never throws', async () => {
    const { valkey, state } = valkeyWith([0, null])
    await flushDraft(valkey, 'doc', { timeoutMs: 50 })
    expect(state.closed).toBe(true)
    const broken = { duplicate: () => ({ on() {}, subscribe: async () => { throw new Error('down') }, disconnect() {} }) }
    await flushDraft(broken as unknown as IORedis, 'doc')
  })
})
