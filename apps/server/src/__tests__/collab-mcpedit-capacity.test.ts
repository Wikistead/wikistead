// mcpEditDraft maps the collab pod's 'capacity' error to a retryable CollabUnavailableError, as it
// does when no pod is listening or the ack times out.
import { describe, it, expect } from 'vitest'
import { mcpEditDraft, CollabUnavailableError, type McpEditResult } from '../collab-mcpedit.js'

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

const EDIT = { op: 'append' as const, content: 'x', user: 'user:u', tenant: 't', sizeCap: 100 }

describe("how mcpEditDraft's ack subscriber maps capacity", () => {
  it("rejects error 'capacity' with a CollabUnavailableError that names the condition", async () => {
    const { valkey, emit } = fakeValkey(1)
    const p = mcpEditDraft(valkey as never, 't:t:p:x', EDIT, { timeoutMs: 500 })
    await flush()
    emit({ ok: false, error: 'capacity' })
    await expect(p).rejects.toBeInstanceOf(CollabUnavailableError)
    await expect(p).rejects.toThrow(/open-document limit/)
  })

  it("resolves other refusals (e.g. 'forbidden') normally", async () => {
    const { valkey, emit } = fakeValkey(1)
    const p = mcpEditDraft(valkey as never, 't:t:p:x', EDIT, { timeoutMs: 500 })
    await flush()
    emit({ ok: false, error: 'forbidden' })
    await expect(p).resolves.toEqual({ ok: false, error: 'forbidden' })
  })

  it('a successful apply resolves normally', async () => {
    const { valkey, emit } = fakeValkey(1)
    const p = mcpEditDraft(valkey as never, 't:t:p:x', EDIT, { timeoutMs: 500 })
    await flush()
    emit({ ok: true })
    await expect(p).resolves.toEqual({ ok: true })
  })

  it('no collab pod listening (0 subscribers) still rejects with CollabUnavailableError', async () => {
    const { valkey } = fakeValkey(0)
    await expect(mcpEditDraft(valkey as never, 't:t:p:x', EDIT)).rejects.toBeInstanceOf(CollabUnavailableError)
  })

  it('an ack timeout still rejects with CollabUnavailableError', async () => {
    const { valkey } = fakeValkey(1)
    await expect(mcpEditDraft(valkey as never, 't:t:p:x', EDIT, { timeoutMs: 10 })).rejects.toBeInstanceOf(CollabUnavailableError)
  })
})
