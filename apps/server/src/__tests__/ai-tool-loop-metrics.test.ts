// ai_tool_loop_* metrics, used to tune DEFAULT_MAX_TURNS and DEFAULT_DEADLINE_MS. Runs the real
// runWithTools loop with a scripted fetcher and reads the exposition text.
import { describe, it, expect } from 'vitest'
import { anthropicProvider, openaiProvider } from '../ai/providers.js'
import { metricsRegistry } from '../metrics.js'
import type { AIProviderConfig, AIToolLoopEvent, AIToolExecution } from '@wikistead/hooks'

const FAKE_KEY = 'sk-test-not-a-real-key'
const TOOLS = [{ name: 'search', description: 'search', inputSchema: { type: 'object', properties: {} } }]

function sseResponse(raw: string): Response {
  const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(raw)); c.close() } })
  return new Response(body, { status: 200 })
}

const anthropicTextDone = (text: string) =>
  'event: message_start\n' + 'data: {"message":{"usage":{"input_tokens":10}}}\n\n' +
  'event: content_block_start\n' + 'data: {"index":0,"content_block":{"type":"text"}}\n\n' +
  'event: content_block_delta\n' + `data: {"index":0,"delta":{"type":"text_delta","text":${JSON.stringify(text)}}}\n\n` +
  'event: content_block_stop\n' + 'data: {"index":0}\n\n' +
  'event: message_delta\n' + 'data: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n'
const openaiTextDone = (text: string) =>
  `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}\n\n` +
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
  'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n' +
  'data: [DONE]\n\n'

async function drain(stream: AsyncIterable<AIToolLoopEvent>): Promise<void> {
  for await (const _ev of stream) { /* drain */ }
}

// Sample count (`_count`) for one label set.
async function histogramSampleCount(metricName: string, labels: Record<string, string>): Promise<number> {
  const metric = await metricsRegistry.getSingleMetric(metricName)?.get()
  // prom-client's types omit `metricName` on histogram values, though it is present at runtime.
  const values = (metric?.values ?? []) as unknown as { metricName?: string; labels?: Record<string, unknown>; value: number }[]
  const entry = values.find((v) =>
    v.metricName === `${metricName}_count` && Object.entries(labels).every(([k, val]) => v.labels?.[k] === val))
  return entry?.value ?? 0
}

const executeTool = async (): Promise<AIToolExecution> => ({ result: 'ok', isError: false })

describe('ai_tool_loop_* metrics', () => {
  it('an anthropic turn records round-trip duration and stopped_reason by provider', async () => {
    await drain(anthropicProvider({ provider: 'anthropic', apiKey: FAKE_KEY, model: 'claude-x' }, { fetcher: async () => sseResponse(anthropicTextDone('hi')) })
      .runWithTools!({ prompt: 'q', tools: TOOLS, executeTool, maxTurns: 10, deadlineMs: 60_000 }))
    const text = await metricsRegistry.metrics()
    expect(text).toMatch(/ai_tool_loop_round_trip_duration_seconds_bucket\{[^}]*provider="anthropic"[^}]*\}/)
    expect(text).toMatch(/ai_tool_loop_stopped_reason_total\{provider="anthropic",stopped_reason="end_turn"\}/)
  })

  it('an openai turn records the same series under provider="openai"', async () => {
    await drain(openaiProvider({ provider: 'openai', apiKey: FAKE_KEY, model: 'gpt-x' }, { fetcher: async () => sseResponse(openaiTextDone('hi')) })
      .runWithTools!({ prompt: 'q', tools: TOOLS, executeTool, maxTurns: 10, deadlineMs: 60_000 }))
    const text = await metricsRegistry.metrics()
    expect(text).toMatch(/ai_tool_loop_round_trip_duration_seconds_bucket\{[^}]*provider="openai"[^}]*\}/)
    expect(text).toMatch(/ai_tool_loop_stopped_reason_total\{provider="openai",stopped_reason="end_turn"\}/)
  })

  it('a past deadline records stopped_reason="deadline" without a duration sample', async () => {
    let called = false
    const before = await histogramSampleCount('ai_tool_loop_round_trip_duration_seconds', { provider: 'anthropic' })
    await drain(anthropicProvider({ provider: 'anthropic', apiKey: FAKE_KEY, model: 'claude-x' }, { fetcher: async () => { called = true; return sseResponse(anthropicTextDone('unreachable')) } })
      .runWithTools!({ prompt: 'q', tools: TOOLS, executeTool, maxTurns: 1000, deadlineMs: -1000 }))
    expect(called, 'no provider call was made').toBe(false)
    const text = await metricsRegistry.metrics()
    expect(text).toMatch(/ai_tool_loop_stopped_reason_total\{provider="anthropic",stopped_reason="deadline"\}/)
    const after = await histogramSampleCount('ai_tool_loop_round_trip_duration_seconds', { provider: 'anthropic' })
    expect(after, 'no duration sample was added').toBe(before)
  })

  it('no label on either series is a tenant, user or other per-request identifier', async () => {
    const text = await metricsRegistry.metrics()
    const series = text.split('\n').filter((l) => l.startsWith('ai_tool_loop_'))
    expect(series.length, 'ai_tool_loop_* series exist').toBeGreaterThan(0)
    for (const line of series) {
      const m = line.match(/\{([^}]*)\}/)
      if (!m) continue
      const keys = m[1]!.split(',').map((kv) => kv.split('=')[0])
      for (const k of keys) expect(['provider', 'stopped_reason', 'le']).toContain(k)
    }
  })
})
