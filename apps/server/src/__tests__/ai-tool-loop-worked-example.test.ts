// DEFAULT_MAX_TURNS and DEFAULT_DEADLINE_MS (tool-loop.ts) are sized with this sequence in mind.
import { describe, it, expect } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { anthropicProvider } from '../ai/providers.js'
import { assistantToolDefs, makeExecuteTool, DEFAULT_MAX_TURNS, DEFAULT_DEADLINE_MS } from '../ai/tool-loop.js'
import type { AIProviderConfig, AIToolLoopEvent } from '@wikistead/hooks'

function sseResponse(raw: string): Response {
  const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(raw)); c.close() } })
  return new Response(body, { status: 200 })
}
const toolUse = (id: string, name: string, argsJson: string) =>
  'event: content_block_start\n' + `data: {"index":0,"content_block":{"type":"tool_use","id":"${id}","name":"${name}"}}\n\n` +
  'event: content_block_delta\n' + `data: {"index":0,"delta":{"type":"input_json_delta","partial_json":${JSON.stringify(argsJson)}}}\n\n` +
  'event: content_block_stop\n' + 'data: {"index":0}\n\n' +
  'event: message_delta\n' + 'data: {"delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":15}}\n\n'
const textDone = (text: string) =>
  'event: content_block_start\n' + 'data: {"index":0,"content_block":{"type":"text"}}\n\n' +
  'event: content_block_delta\n' + `data: {"index":0,"delta":{"type":"text_delta","text":${JSON.stringify(text)}}}\n\n` +
  'event: content_block_stop\n' + 'data: {"index":0}\n\n' +
  'event: message_delta\n' + 'data: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":15}}\n\n'

describe('the worked example "summarize page Foo and file the result as a new page"', () => {
  it('runs end to end through the tool loop in six round trips', async () => {
    const app = Fastify()
    ;(app as unknown as { fga: unknown }).fga = {
      check: async () => ({ allowed: true }),
      batchCheck: async ({ checks }: { checks: { correlationId: string }[] }) => ({ result: checks.map((c) => ({ correlationId: c.correlationId, allowed: true })) }),
      // create_page writes an ownership tuple and publish_page reads the page's tuples.
      write: async () => {},
      read: async () => ({ tuples: [] }),
    }
    ;(app as unknown as { searchDriver: unknown }).searchDriver = { search: async () => [{ id: 'p-foo', title: 'Foo' }] }
    // A fake collab pod: `publish` reports one subscriber and acks `{ok:true}` a tick later, after
    // mcpEditDraft has attached its message listener, so edit_body succeeds.
    type AckCb = (channel: string, msg: string) => void
    let lastSub: { cb?: AckCb } | null = null
    ;(app as unknown as { valkey: unknown }).valkey = {
      duplicate: () => {
        const sub: { cb?: AckCb; subscribe: () => Promise<void>; on: (e: string, cb: AckCb) => void; disconnect: () => void } = {
          cb: undefined, subscribe: async () => {}, on: (_e, cb) => { sub.cb = cb }, disconnect: () => {},
        }
        lastSub = sub
        return sub
      },
      publish: async (channel: string) => {
        if (!channel.startsWith('wks:mcpedit:')) return 0
        setImmediate(() => lastSub?.cb?.('ack', JSON.stringify({ ok: true })))
        return 1
      },
    }
    ;(app as unknown as { storageDriver: unknown }).storageDriver = { putObject: async () => {} }
    app.get('/probe', async (req) => {
      ;(req as unknown as { tenant: unknown }).tenant = { id: 'tenant_dev', plan: undefined }
      const fixedRow = { title: 'Foo', published_md: '# Foo\n\nSome long content about Foo.', published_at: new Date(), ydoc: null, id: 'new-page-id' }
      const stubSql = async () => [fixedRow]
      // db.tx(fn) just passes the stub `sql` through.
      ;(req as unknown as { db: unknown }).db = { sql: stubSql, tx: async (fn: (sql: unknown) => unknown) => fn(stubSql) }
      ;(req as unknown as { user: unknown }).user = { sub: 'u1', groups: [] }

      // The scripted 6-turn conversation: search -> get_page -> create_page -> edit_body ->
      // publish_page -> final text. Each `fetcher` call answers one provider round trip.
      const script = [
        toolUse('t1', 'search', '{"query":"Foo"}'),
        toolUse('t2', 'get_page', '{"pageId":"p-foo"}'),
        toolUse('t3', 'create_page', '{"spaceId":"s1","title":"Foo Summary"}'),
        toolUse('t4', 'edit_body', '{"pageId":"new-page-id","op":"append","content":"Foo is about..."}'),
        toolUse('t5', 'publish_page', '{"pageId":"new-page-id"}'),
        textDone('Done — I created "Foo Summary" and published it.'),
      ]
      let call = 0
      const fetcher = async () => { const sse = script[call]!; call += 1; return sseResponse(sse) }
      const config: AIProviderConfig = { provider: 'anthropic', apiKey: 'sk-worked-example', model: 'claude-x' }

      const started = Date.now()
      const events: AIToolLoopEvent[] = []
      for await (const ev of anthropicProvider(config, { fetcher }).runWithTools!({
        prompt: 'Summarize the page "Foo" and file the result as a new page named "Foo Summary".',
        tools: assistantToolDefs(),
        executeTool: makeExecuteTool(req, app),
        maxTurns: DEFAULT_MAX_TURNS,
        deadlineMs: DEFAULT_DEADLINE_MS,
      })) events.push(ev)
      const elapsedMs = Date.now() - started

      return {
        providerCalls: call,
        toolResults: events.filter((e) => e.type === 'tool_result'),
        done: events.at(-1),
        elapsedMs, // wall-clock against stubs, far from production latency
      }
    })
    await app.ready()
    try {
      const res = await app.inject({ method: 'GET', url: '/probe' })
      const body = res.json()

      // A scripted sequence of 5 tool calls and a final answer. It says nothing about a real model's turn count.
      expect(body.providerCalls).toBe(6)
      expect(body.done).toMatchObject({ type: 'done', turns: 6, stoppedReason: 'end_turn' })
      expect(body.toolResults).toHaveLength(5)
      expect(body.toolResults.every((r: { isError: boolean }) => r.isError === false), 'every tool call in the worked example succeeded against the real broker functions').toBe(true)

      // Real models take less direct paths, so DEFAULT_MAX_TURNS is well above 6.
      expect(body.elapsedMs).toBeLessThan(5000) // only a sanity bound
    } finally {
      await app.close()
    }
  })

  // Covers makeExecuteTool's `abortLoop: e.kind === 'authz_denied'` with a real denial.
  it('aborts after one provider call when a write tool is denied', async () => {
    const app = Fastify()
    ;(app as unknown as { fga: unknown }).fga = { check: async () => ({ allowed: false }) } // no edit permission
    ;(app as unknown as { valkey: unknown }).valkey = { duplicate: () => ({ subscribe: async () => {}, on: () => {}, disconnect: () => {} }), publish: async () => 0 }
    app.get('/probe', async (req) => {
      ;(req as unknown as { tenant: unknown }).tenant = { id: 'tenant_dev', plan: undefined }
      ;(req as unknown as { db: unknown }).db = { sql: async () => [], tx: async (fn: (sql: unknown) => unknown) => fn(async () => []) }
      ;(req as unknown as { user: unknown }).user = { sub: 'u1', groups: [] }

      let call = 0
      const fetcher = async () => { call += 1; return sseResponse(toolUse('t1', 'edit_body', '{"pageId":"secret-page","op":"append","content":"x"}')) }
      const config: AIProviderConfig = { provider: 'anthropic', apiKey: 'sk-worked-example', model: 'claude-x' }

      const events: AIToolLoopEvent[] = []
      for await (const ev of anthropicProvider(config, { fetcher }).runWithTools!({
        prompt: 'Edit the secret page.',
        tools: assistantToolDefs(),
        executeTool: makeExecuteTool(req, app),
        maxTurns: DEFAULT_MAX_TURNS,
        deadlineMs: DEFAULT_DEADLINE_MS,
      })) events.push(ev)

      return { providerCalls: call, events }
    })
    await app.ready()
    try {
      const res = await app.inject({ method: 'GET', url: '/probe' })
      const body = res.json()
      expect(body.providerCalls, 'no second provider call after the 403').toBe(1)
      expect(body.events.at(-1)).toMatchObject({ type: 'done', stoppedReason: 'authz_denied', turns: 1 })
      expect(body.events).toContainEqual({ type: 'tool_result', id: 't1', name: 'edit_body', result: 'cannot edit that page', isError: true })
    } finally {
      await app.close()
    }
  })
})
