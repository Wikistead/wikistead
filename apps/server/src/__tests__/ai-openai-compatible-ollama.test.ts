// The OpenAI-compatible provider against a local Ollama. Skipped unless AI_E2E_OLLAMA_BASE_URL is set.
import { describe, it, expect } from 'vitest'
import { openaiCompatibleProvider } from '../ai/providers.js'
import type { AIProviderConfig, AIToolDef } from '@wikistead/hooks'

const BASE_URL = process.env.AI_E2E_OLLAMA_BASE_URL
const MODEL = process.env.AI_E2E_OLLAMA_MODEL ?? 'qwen3.5:9b'

// Built inside each test: `describe.skipIf` still runs the describe body, and the provider throws
// without a base_url.
function getProvider() {
  const config: AIProviderConfig = { provider: 'openai-compatible', apiKey: 'ollama-does-not-check-this', model: MODEL, baseUrl: BASE_URL }
  const fetcher = (url: string, init: RequestInit) => fetch(url, init)
  return openaiCompatibleProvider(config, { fetcher })
}

describe.skipIf(!BASE_URL)('openaiCompatibleProvider against a real local Ollama', () => {
  it('complete() returns non-empty text from the real model', async () => {
    const provider = getProvider()
    const result = await provider.complete({ prompt: 'Reply with exactly the single word: pong' })
    expect(result.text.trim().length).toBeGreaterThan(0)
  }, 60_000)

  it('stream() yields at least one delta event before done', async () => {
    const provider = getProvider()
    const events = []
    for await (const e of provider.stream!({ prompt: 'Count from one to three.' })) events.push(e)
    expect(events.some((e) => e.type === 'delta')).toBe(true)
    expect(events.at(-1)?.type).toBe('done')
  }, 60_000)

  it('runWithTools() calls the tool or ends the turn without throwing or hanging', async () => {
    const provider = getProvider()
    const tool: AIToolDef = {
      name: 'get_weather',
      description: 'Get the current weather for a city. Call this whenever asked about weather.',
      inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    }
    let toolWasCalled = false
    const executeTool = async () => { toolWasCalled = true; return { result: { tempC: 20, condition: 'sunny' }, isError: false } }
    const events = []
    for await (const e of provider.runWithTools!({
      prompt: 'What is the weather in Tokyo? Use the get_weather tool if you have one.',
      tools: [tool],
      executeTool,
      maxTurns: 3,
      deadlineMs: 60_000,
    })) events.push(e)
    const last = events.at(-1) as { type: string; stoppedReason?: string } | undefined
    expect(last?.type).toBe('done')
    // The model may or may not call the tool. If it did, the tool_call/tool_result events are present.
    if (toolWasCalled) {
      expect(events.some((e) => e.type === 'tool_call')).toBe(true)
      expect(events.some((e) => e.type === 'tool_result')).toBe(true)
    } else {
      expect(last?.stoppedReason).toBe('end_turn')
    }
  }, 90_000)
})
