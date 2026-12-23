// mcpEditDraft returns `before`/`after` from a successful ack and sends the undo-only `restore_draft`
// op like any other. Only the collab server's ack JSON is faked.
import { describe, it, expect } from 'vitest'
import { mcpEditDraft, type McpEditResult } from '../collab-mcpedit.js'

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
  return { valkey, emit: (result: McpEditResult) => messageCb?.('wks:mcpeditack:x', JSON.stringify(result)) }
}
const flush = () => new Promise((r) => setTimeout(r, 0))

describe('mcpEditDraft acks and restore_draft', () => {
  it('a successful edit resolves with before/after from the ack', async () => {
    const { valkey, emit } = fakeValkey(1)
    const p = mcpEditDraft(valkey as never, 't:t:p:x', { op: 'append', content: 'new', user: 'user:u', tenant: 't', sizeCap: 100 }, { timeoutMs: 500 })
    await flush()
    emit({ ok: true, before: '# Old', after: '# Old\n\nnew' })
    await expect(p).resolves.toEqual({ ok: true, before: '# Old', after: '# Old\n\nnew' })
  })

  it('sends restore_draft like any other op', async () => {
    const { valkey, emit } = fakeValkey(1)
    const p = mcpEditDraft(valkey as never, 't:t:p:x', { op: 'restore_draft', content: '# Restored', user: 'user:u', tenant: 't', sizeCap: 100 }, { timeoutMs: 500 })
    await flush()
    emit({ ok: true, before: '# Edited', after: '# Restored' })
    await expect(p).resolves.toEqual({ ok: true, before: '# Edited', after: '# Restored' })
  })

  it('a failed edit has no before/after', async () => {
    const { valkey, emit } = fakeValkey(1)
    const p = mcpEditDraft(valkey as never, 't:t:p:x', { op: 'append', content: 'x', user: 'user:u', tenant: 't', sizeCap: 100 }, { timeoutMs: 500 })
    await flush()
    emit({ ok: false, error: 'section not found: X' })
    await expect(p).resolves.toEqual({ ok: false, error: 'section not found: X' })
  })
})
