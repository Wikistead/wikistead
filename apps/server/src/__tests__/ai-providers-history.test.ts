import { describe, it, expect } from 'vitest'
import { anthropicProvider, openaiProvider } from '../ai/providers.js'
import type { AIProviderConfig } from '@wikistead/hooks'

const FAKE_KEY = 'sk-test-not-a-real-key-history'
const TOOLS = [{ name: 'search', description: 'search', inputSchema: { type: 'object', properties: {} } }]

function sseResponse(raw: string): Response {
  const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(raw)); c.close() } })
  return new Response(body, { status: 200 })
}
const anthropicTextDone = (text: string) =>
  'event: content_block_start\n' + 'data: {"index":0,"content_block":{"type":"text"}}\n\n' +
  'event: content_block_delta\n' + `data: {"index":0,"delta":{"type":"text_delta","text":${JSON.stringify(text)}}}\n\n` +
  'event: content_block_stop\n' + 'data: {"index":0}\n\n' +
  'event: message_delta\n' + 'data: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n'
const openaiTextDone = (text: string) =>
  `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}\n\n` +
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
  'data: [DONE]\n\n'

describe('history replay', () => {
  it('anthropicProvider.runWithTools sends history before the current prompt', async () => {
    let capturedBody: { messages?: unknown } | undefined
    const fetcher = async (_u: string, init: RequestInit) => { capturedBody = JSON.parse(init.body as string); return sseResponse(anthropicTextDone('ok')) }
    const config: AIProviderConfig = { provider: 'anthropic', apiKey: FAKE_KEY, model: 'claude-x' }
    const executeTool = async () => ({ result: 'unused', isError: false })
    for await (const _ev of anthropicProvider(config, { fetcher }).runWithTools!({
      prompt: 'now make it a bullet list',
      history: [
        { role: 'user', text: 'summarize page Foo' },
        { role: 'assistant', text: 'Foo is about widgets.' },
      ],
      tools: TOOLS,
      executeTool,
      maxTurns: 10,
      deadlineMs: 60_000,
    })) { /* drain */ }

    expect(capturedBody?.messages).toEqual([
      { role: 'user', content: 'summarize page Foo' },
      { role: 'assistant', content: 'Foo is about widgets.' },
      { role: 'user', content: 'now make it a bullet list' },
    ])
  })

  it('openaiProvider.runWithTools sends history after the system context and before the prompt', async () => {
    let capturedBody: { messages?: unknown } | undefined
    const fetcher = async (_u: string, init: RequestInit) => { capturedBody = JSON.parse(init.body as string); return sseResponse(openaiTextDone('ok')) }
    const config: AIProviderConfig = { provider: 'openai', apiKey: FAKE_KEY, model: 'gpt-x' }
    const executeTool = async () => ({ result: 'unused', isError: false })
    for await (const _ev of openaiProvider(config, { fetcher }).runWithTools!({
      prompt: 'now make it a bullet list',
      context: 'The user has page Foo open.',
      history: [
        { role: 'user', text: 'summarize page Foo' },
        { role: 'assistant', text: 'Foo is about widgets.' },
      ],
      tools: TOOLS,
      executeTool,
      maxTurns: 10,
      deadlineMs: 60_000,
    })) { /* drain */ }

    expect(capturedBody?.messages).toEqual([
      { role: 'system', content: 'The user has page Foo open.' },
      { role: 'user', content: 'summarize page Foo' },
      { role: 'assistant', content: 'Foo is about widgets.' },
      { role: 'user', content: 'now make it a bullet list' },
    ])
  })

  it('an absent or empty history changes nothing', async () => {
    let capturedBody: { messages?: unknown } | undefined
    const fetcher = async (_u: string, init: RequestInit) => { capturedBody = JSON.parse(init.body as string); return sseResponse(anthropicTextDone('ok')) }
    const config: AIProviderConfig = { provider: 'anthropic', apiKey: FAKE_KEY, model: 'claude-x' }
    const executeTool = async () => ({ result: 'unused', isError: false })
    for await (const _ev of anthropicProvider(config, { fetcher }).runWithTools!({ prompt: 'q', tools: TOOLS, executeTool, maxTurns: 10, deadlineMs: 60_000 })) { /* drain */ }
    expect(capturedBody?.messages).toEqual([{ role: 'user', content: 'q' }])
  })
})
