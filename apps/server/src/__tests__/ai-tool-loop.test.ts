import { describe, it, expect } from 'vitest'
import { anthropicProvider, openaiProvider } from '../ai/providers.js'
import type { AIProviderConfig, AIToolLoopEvent, AIToolExecution } from '@wikistead/hooks'

const FAKE_KEY = 'sk-test-not-a-real-key'
const TOOLS = [{ name: 'search', description: 'search', inputSchema: { type: 'object', properties: {} } }]

function sseResponse(raw: string, status = 200): Response {
  const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(raw)); c.close() } })
  return new Response(body, { status })
}

// -- Anthropic SSE scripting ------------------------------------------------------------------
const anthropicToolUse = (id: string, name: string, argsJson: string, inputTokens: number, outputTokens: number) =>
  'event: message_start\n' + `data: {"message":{"usage":{"input_tokens":${inputTokens}}}}\n\n` +
  'event: content_block_start\n' + `data: {"index":0,"content_block":{"type":"tool_use","id":"${id}","name":"${name}"}}\n\n` +
  'event: content_block_delta\n' + `data: {"index":0,"delta":{"type":"input_json_delta","partial_json":${JSON.stringify(argsJson)}}}\n\n` +
  'event: content_block_stop\n' + 'data: {"index":0}\n\n' +
  'event: message_delta\n' + `data: {"delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":${outputTokens}}}\n\n`
const anthropicTextDone = (text: string, inputTokens: number, outputTokens: number) =>
  'event: message_start\n' + `data: {"message":{"usage":{"input_tokens":${inputTokens}}}}\n\n` +
  'event: content_block_start\n' + 'data: {"index":0,"content_block":{"type":"text"}}\n\n' +
  'event: content_block_delta\n' + `data: {"index":0,"delta":{"type":"text_delta","text":${JSON.stringify(text)}}}\n\n` +
  'event: content_block_stop\n' + 'data: {"index":0}\n\n' +
  'event: message_delta\n' + `data: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":${outputTokens}}}\n\n`

async function collect(stream: AsyncIterable<AIToolLoopEvent>): Promise<AIToolLoopEvent[]> {
  const out: AIToolLoopEvent[] = []
  for await (const ev of stream) out.push(ev)
  return out
}

describe('anthropicProvider.runWithTools()', () => {
  const config: AIProviderConfig = { provider: 'anthropic', apiKey: FAKE_KEY, model: 'claude-x' }

  it('runs a tool call then a final answer and sends the tool schema', async () => {
    let call = 0
    let capturedFirstBody: unknown
    const fetcher = async (_u: string, init: RequestInit) => {
      call += 1
      if (call === 1) { capturedFirstBody = JSON.parse(init.body as string); return sseResponse(anthropicToolUse('t1', 'search', '{"query":"Foo"}', 50, 20)) }
      return sseResponse(anthropicTextDone('Found it.', 80, 10))
    }
    const executeTool = async (name: string, args: Record<string, unknown>): Promise<AIToolExecution> => {
      expect(name).toBe('search')
      expect(args).toEqual({ query: 'Foo' })
      return { result: { results: [{ id: 'p1', title: 'Foo' }] }, isError: false }
    }
    const events = await collect(anthropicProvider(config, { fetcher }).runWithTools!({ prompt: 'find Foo', tools: TOOLS, executeTool, maxTurns: 10, deadlineMs: 60_000 }))

    expect(call).toBe(2) // exactly two provider round trips
    expect((capturedFirstBody as { tools: unknown }).tools).toEqual([{ name: 'search', description: 'search', input_schema: { type: 'object', properties: {} } }])
    expect(events).toContainEqual({ type: 'tool_call', id: 't1', name: 'search', args: { query: 'Foo' } })
    expect(events).toContainEqual({ type: 'tool_result', id: 't1', name: 'search', result: { results: [{ id: 'p1', title: 'Foo' }] }, isError: false })
    expect(events).toContainEqual({ type: 'delta', text: 'Found it.' })
    expect(events.at(-1)).toEqual({ type: 'done', inputTokens: 130, outputTokens: 30, turns: 2, stoppedReason: 'end_turn' })
  })

  it('sums input/output tokens across every turn, not just the last one', async () => {
    let call = 0
    const fetcher = async () => {
      call += 1
      if (call <= 2) return sseResponse(anthropicToolUse(`t${call}`, 'search', '{"query":"x"}', 10, 5))
      return sseResponse(anthropicTextDone('done', 10, 5))
    }
    const executeTool = async (): Promise<AIToolExecution> => ({ result: 'ok', isError: false })
    const events = await collect(anthropicProvider(config, { fetcher }).runWithTools!({ prompt: 'q', tools: TOOLS, executeTool, maxTurns: 10, deadlineMs: 60_000 }))
    const doneEv = events.at(-1) as { inputTokens: number; outputTokens: number }
    // 3 turns x (10 input, 5 output).
    expect(doneEv.inputTokens).toBe(30)
    expect(doneEv.outputTokens).toBe(15)
  })

  // An authz refusal must never be fed back to the model as an ordinary tool result.
  it('aborts on an authz-denied tool call without calling the provider again', async () => {
    let call = 0
    const fetcher = async () => { call += 1; return sseResponse(anthropicToolUse('t1', 'edit_body', '{"pageId":"p1"}', 10, 5)) }
    const executeTool = async (): Promise<AIToolExecution> => ({ result: 'cannot edit that page', isError: true, abortLoop: true })
    const events = await collect(anthropicProvider(config, { fetcher }).runWithTools!({ prompt: 'edit it', tools: TOOLS, executeTool, maxTurns: 10, deadlineMs: 60_000 }))

    expect(call, 'no second provider call after an authz abort').toBe(1)
    expect(events.at(-1)).toMatchObject({ type: 'done', stoppedReason: 'authz_denied', turns: 1 })
    // The refusal is streamed as a tool_result event for the UI but never sent back to the model.
    expect(events).toContainEqual({ type: 'tool_result', id: 't1', name: 'edit_body', result: 'cannot edit that page', isError: true })
  })

  it('feeds other tool errors back as a tool result and continues', async () => {
    let call = 0
    const fetcher = async () => {
      call += 1
      if (call === 1) return sseResponse(anthropicToolUse('t1', 'search', '{}', 10, 5))
      return sseResponse(anthropicTextDone('no luck, let me know more', 10, 5))
    }
    const executeTool = async (): Promise<AIToolExecution> => ({ result: 'query is required', isError: true })
    const events = await collect(anthropicProvider(config, { fetcher }).runWithTools!({ prompt: 'q', tools: TOOLS, executeTool, maxTurns: 10, deadlineMs: 60_000 }))
    expect(call).toBe(2) // the loop did continue to a second turn
    expect(events.at(-1)).toMatchObject({ stoppedReason: 'end_turn' })
  })

  it('stops at maxTurns when the model keeps calling tools', async () => {
    const fetcher = async () => sseResponse(anthropicToolUse('t', 'search', '{}', 1, 1))
    const executeTool = async (): Promise<AIToolExecution> => ({ result: 'ok', isError: false })
    const events = await collect(anthropicProvider(config, { fetcher }).runWithTools!({ prompt: 'q', tools: TOOLS, executeTool, maxTurns: 3, deadlineMs: 60_000 }))
    expect(events.at(-1)).toEqual({ type: 'done', inputTokens: 3, outputTokens: 3, turns: 3, stoppedReason: 'max_turns' })
  })

  it('stops before any provider call when the deadline has passed', async () => {
    let called = false
    const fetcher = async () => { called = true; return sseResponse(anthropicToolUse('t', 'search', '{}', 1, 1)) }
    const executeTool = async (): Promise<AIToolExecution> => ({ result: 'ok', isError: false })
    // A negative deadlineMs is always in the past; 0 would race the first check.
    const events = await collect(anthropicProvider(config, { fetcher }).runWithTools!({ prompt: 'q', tools: TOOLS, executeTool, maxTurns: 1000, deadlineMs: -1000 }))
    expect(called, 'no provider call should have been made at all').toBe(false)
    expect(events).toEqual([{ type: 'done', turns: 0, stoppedReason: 'deadline' }])
  })

  it('never sends the tools field from complete() or stream()', async () => {
    let sawTools = false
    const fetcher = async (_u: string, init: RequestInit) => { if (JSON.parse(init.body as string).tools) sawTools = true; return sseResponse('event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"x"}}\n\n') }
    for await (const _ev of anthropicProvider(config, { fetcher }).stream!({ prompt: 'q' })) break
    expect(sawTools).toBe(false)
  })
})

// -- OpenAI SSE scripting -----------------------------------------------------------------------
const openaiToolCall = (id: string, name: string, argsJson: string) =>
  `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"${id}","function":{"name":"${name}","arguments":""}}]}}]}\n\n` +
  `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":${JSON.stringify(argsJson)}}}]}}]}\n\n` +
  'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n' +
  'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n' +
  'data: [DONE]\n\n'
const openaiTextDone = (text: string) =>
  `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}\n\n` +
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
  'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n' +
  'data: [DONE]\n\n'

describe('openaiProvider.runWithTools()', () => {
  const config: AIProviderConfig = { provider: 'openai', apiKey: FAKE_KEY, model: 'gpt-x' }

  it('runs a tool call then a final answer with the OpenAI function-calling schema', async () => {
    let call = 0
    let capturedFirstBody: unknown
    const fetcher = async (_u: string, init: RequestInit) => {
      call += 1
      if (call === 1) { capturedFirstBody = JSON.parse(init.body as string); return sseResponse(openaiToolCall('call_1', 'search', '{"query":"Foo"}')) }
      return sseResponse(openaiTextDone('Found it.'))
    }
    const executeTool = async (name: string, args: Record<string, unknown>): Promise<AIToolExecution> => {
      expect(name).toBe('search')
      expect(args).toEqual({ query: 'Foo' })
      return { result: { results: [] }, isError: false }
    }
    const events = await collect(openaiProvider(config, { fetcher }).runWithTools!({ prompt: 'find Foo', tools: TOOLS, executeTool, maxTurns: 10, deadlineMs: 60_000 }))

    expect(call).toBe(2)
    expect((capturedFirstBody as { tools: unknown }).tools).toEqual([{ type: 'function', function: { name: 'search', description: 'search', parameters: { type: 'object', properties: {} } } }])
    expect(events).toContainEqual({ type: 'tool_call', id: 'call_1', name: 'search', args: { query: 'Foo' } })
    expect(events.at(-1)).toEqual({ type: 'done', inputTokens: 20, outputTokens: 10, turns: 2, stoppedReason: 'end_turn' })
  })

  it('sums tokens across every turn', async () => {
    let call = 0
    const fetcher = async () => { call += 1; return call === 1 ? sseResponse(openaiToolCall('c1', 'search', '{}')) : sseResponse(openaiTextDone('done')) }
    const executeTool = async (): Promise<AIToolExecution> => ({ result: 'ok', isError: false })
    const events = await collect(openaiProvider(config, { fetcher }).runWithTools!({ prompt: 'q', tools: TOOLS, executeTool, maxTurns: 10, deadlineMs: 60_000 }))
    expect(events.at(-1)).toMatchObject({ inputTokens: 20, outputTokens: 10 }) // 2 turns x (10, 5)
  })

  it('aborts on an authz-denied tool call without calling the provider again', async () => {
    let call = 0
    const fetcher = async () => { call += 1; return sseResponse(openaiToolCall('c1', 'edit_body', '{}')) }
    const executeTool = async (): Promise<AIToolExecution> => ({ result: 'cannot edit that page', isError: true, abortLoop: true })
    const events = await collect(openaiProvider(config, { fetcher }).runWithTools!({ prompt: 'q', tools: TOOLS, executeTool, maxTurns: 10, deadlineMs: 60_000 }))
    expect(call).toBe(1)
    expect(events.at(-1)).toMatchObject({ stoppedReason: 'authz_denied' })
  })
})
