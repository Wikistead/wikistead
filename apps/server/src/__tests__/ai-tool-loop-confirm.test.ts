// makeConfirmGatedExecuteTool pauses create_comment and publish_page for user confirmation and runs
// other tools immediately. Uses a stub Valkey. ai-confirmation-gate.test.ts covers the real pub/sub.
import { describe, it, expect } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { makeConfirmGatedExecuteTool, type ToolCallIdCell } from '../ai/tool-loop.js'

type MsgCb = (channel: string, msg: string) => void

// Tracks subscriptions per channel, so resolving one invocation never answers another.
function makeValkeyStub() {
  const subs = new Map<string, MsgCb[]>()
  return {
    valkey: {
      duplicate: () => {
        let subscribedChannel: string | undefined
        return {
          subscribe: async (ch: string) => { subscribedChannel = ch; if (!subs.has(ch)) subs.set(ch, []) },
          on: (_e: string, cb: MsgCb) => { if (subscribedChannel) subs.get(subscribedChannel)!.push(cb) },
          disconnect: () => {},
        }
      },
      publish: async (ch: string, msg: string) => {
        const cbs = subs.get(ch) ?? []
        for (const cb of cbs) cb(ch, msg)
        return cbs.length
      },
    },
    // Simulates the confirm route. Call it after the tool call has subscribed.
    async resolve(invocationId: string, toolCallId: string, proceed: boolean) {
      const chan = `wks:ai-confirm:${invocationId}`
      const cbs = subs.get(chan) ?? []
      for (const cb of cbs) cb(chan, JSON.stringify({ tenantId: 'tenant_dev', userId: 'u1', toolCallId, proceed }))
    },
  }
}

function makeApp(valkey: unknown): FastifyInstance {
  const app = Fastify()
  ;(app as unknown as { valkey: unknown }).valkey = valkey
  return app
}

describe('makeConfirmGatedExecuteTool', () => {
  it('runs create_comment only after it is confirmed', async () => {
    const stub = makeValkeyStub()
    const app = makeApp(stub.valkey)
    const req = { tenant: { id: 'tenant_dev' }, user: { sub: 'u1', groups: [] }, db: { sql: async () => [{ id: 'thread-1' }] }, log: { error: () => {} } } as never
    const pendingToolCallId: ToolCallIdCell = { current: 't1' }
    const execute = makeConfirmGatedExecuteTool(req, app, 'inv-1', pendingToolCallId, 5000)

    let settled = false
    const promise = execute('create_comment', { pageId: 'p1', body: 'nice page' }).then((r) => { settled = true; return r })
    await new Promise((r) => setTimeout(r, 20))
    expect(settled, 'still waiting for confirmation').toBe(false)

    await stub.resolve('inv-1', 't1', true)
    const result = await promise
    // The tool may fail against the stub db. It only has to be reached.
    expect(result.result).not.toBe('the user did not confirm this action')
  })

  it('does not run a declined create_comment', async () => {
    const stub = makeValkeyStub()
    const app = makeApp(stub.valkey)
    let dbCalled = false
    const req = { tenant: { id: 'tenant_dev' }, user: { sub: 'u1', groups: [] }, db: { sql: async () => { dbCalled = true; return [] } } } as never
    const pendingToolCallId: ToolCallIdCell = { current: 't2' }
    const execute = makeConfirmGatedExecuteTool(req, app, 'inv-2', pendingToolCallId, 5000)

    const promise = execute('create_comment', { pageId: 'p1', body: 'x' })
    await new Promise((r) => setTimeout(r, 20))
    await stub.resolve('inv-2', 't2', false)
    const result = await promise

    expect(result).toEqual({ result: 'the user did not confirm this action', isError: true })
    expect(dbCalled, 'no db call after a decline').toBe(false)
  })

  it('treats an unanswered publish_page as declined after the timeout', async () => {
    const stub = makeValkeyStub()
    const app = makeApp(stub.valkey)
    let dbCalled = false
    const req = { tenant: { id: 'tenant_dev' }, user: { sub: 'u1', groups: [] }, db: { sql: async () => { dbCalled = true; return [] }, tx: async (fn: (s: unknown) => unknown) => fn(async () => []) } } as never
    const pendingToolCallId: ToolCallIdCell = { current: 't3' }
    const execute = makeConfirmGatedExecuteTool(req, app, 'inv-3', pendingToolCallId, 30)

    const result = await execute('publish_page', { pageId: 'p1' })
    expect(result).toEqual({ result: 'the user did not confirm this action', isError: true })
    expect(dbCalled).toBe(false)
  })

  // A decision for another toolCallId is ignored, so a stale approval cannot apply to a later call.
  it('ignores a confirmation for a different tool call id', async () => {
    const stub = makeValkeyStub()
    const app = makeApp(stub.valkey)
    let dbCalled = false
    const req = { tenant: { id: 'tenant_dev' }, user: { sub: 'u1', groups: [] }, db: { sql: async () => { dbCalled = true; return [] } } } as never
    const pendingToolCallId: ToolCallIdCell = { current: 'the-real-call' }
    const execute = makeConfirmGatedExecuteTool(req, app, 'inv-5', pendingToolCallId, 50)

    const promise = execute('create_comment', { pageId: 'p1', body: 'x' })
    await new Promise((r) => setTimeout(r, 10))
    await stub.resolve('inv-5', 'a-stale-earlier-call', true)
    const result = await promise // times out

    expect(result).toEqual({ result: 'the user did not confirm this action', isError: true })
    expect(dbCalled, 'no db call from a stale approval').toBe(false)
  })

  it('runs other tools without waiting', async () => {
    const stub = makeValkeyStub()
    const app = makeApp(stub.valkey)
    ;(app as unknown as { fga: unknown }).fga = { check: async () => true }
    const req = {
      tenant: { id: 'tenant_dev' },
      user: { sub: 'u1', groups: [] },
      db: { sql: async () => [{ title: 'T', published_md: 'x', published_at: new Date(), ydoc: null }] },
    } as never
    const pendingToolCallId: ToolCallIdCell = { current: 't4' }
    const execute = makeConfirmGatedExecuteTool(req, app, 'inv-4', pendingToolCallId, 60_000) // longer than the test timeout
    const result = await execute('get_page', { pageId: 'p1' })
    expect(result.result).not.toBe('the user did not confirm this action')
  })
})
