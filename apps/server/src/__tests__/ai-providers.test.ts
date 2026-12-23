import { describe, it, expect, afterEach } from 'vitest'
import { anthropicProvider, openaiProvider, geminiProvider, openaiCompatibleProvider, registerBuiltinAiProviders } from '../ai/providers.js'
import { getAIProviderFactory, resetAIProviderFactory } from '@wikistead/hooks'
import type { AIProviderConfig, AIToolDef } from '@wikistead/hooks'

const FAKE_KEY = 'sk-test-not-a-real-key-providers'

describe('anthropicProvider', () => {
  const config: AIProviderConfig = { provider: 'anthropic', apiKey: FAKE_KEY, model: 'claude-x' }

  it('sends the key, model and prompt and parses a Messages API response', async () => {
    let capturedUrl = '', capturedInit: RequestInit | undefined
    const fetcher = async (url: string, init: RequestInit) => {
      capturedUrl = url; capturedInit = init
      return new Response(JSON.stringify({
        content: [{ type: 'text', text: 'the answer' }],
        usage: { input_tokens: 12, output_tokens: 34 },
      }), { status: 200 })
    }
    const provider = anthropicProvider(config, { fetcher })
    const result = await provider.complete({ prompt: 'what is X?', context: 'some context' })

    expect(result).toEqual({ text: 'the answer', inputTokens: 12, outputTokens: 34 })
    expect(capturedUrl).toBe('https://api.anthropic.com/v1/messages')
    const headers = capturedInit!.headers as Record<string, string>
    expect(headers['x-api-key']).toBe(FAKE_KEY)
    expect(headers['anthropic-version']).toBe('2023-06-01')
    const body = JSON.parse(capturedInit!.body as string)
    expect(body.model).toBe('claude-x')
    expect(body.system).toBe('some context')
    expect(body.messages).toEqual([{ role: 'user', content: 'what is X?' }])
  })

  it('falls back to text-only (no split) when usage is absent from the response', async () => {
    const fetcher = async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }), { status: 200 })
    const result = await anthropicProvider(config, { fetcher }).complete({ prompt: 'q' })
    expect(result).toEqual({ text: 'ok' })
  })

  it('joins multiple text blocks and ignores non-text blocks', async () => {
    const fetcher = async () => new Response(JSON.stringify({
      content: [{ type: 'text', text: 'a' }, { type: 'tool_use', text: 'ignored' }, { type: 'text', text: 'b' }],
    }), { status: 200 })
    const result = await anthropicProvider(config, { fetcher }).complete({ prompt: 'q' })
    expect(result.text).toBe('ab')
  })

  it('an unset model throws a configuration error before any network call', async () => {
    let called = false
    const fetcher = async (): Promise<Response> => { called = true; throw new Error('should never be called') }
    const noModel: AIProviderConfig = { provider: 'anthropic', apiKey: FAKE_KEY }
    await expect(anthropicProvider(noModel, { fetcher }).complete({ prompt: 'q' }))
      .rejects.toMatchObject({ statusCode: 500, code: 'ai_provider_no_model' })
    expect(called).toBe(false)
  })

  it('maps a non-2xx response to a 502 without the key or the upstream body', async () => {
    const fetcher = async () => new Response(JSON.stringify({ error: { message: `bad request for key ${FAKE_KEY}` } }), { status: 401 })
    let caught: unknown
    try {
      await anthropicProvider(config, { fetcher }).complete({ prompt: 'q' })
    } catch (e) {
      caught = e
    }
    expect(caught).toMatchObject({ statusCode: 502, code: 'ai_provider_upstream_error' })
    const serialized = JSON.stringify({ message: (caught as Error).message, ...caught as object })
    expect(serialized).not.toContain(FAKE_KEY)
    expect(serialized).not.toContain('bad request')
  })

  it('maps a network failure or timeout to the same 502', async () => {
    const fetcher = async (): Promise<Response> => { throw new DOMException('The operation was aborted', 'AbortError') }
    await expect(anthropicProvider(config, { fetcher }).complete({ prompt: 'q' }))
      .rejects.toMatchObject({ statusCode: 502, code: 'ai_provider_upstream_error' })
  })

  it('maps an unparseable 2xx body to the same 502', async () => {
    const fetcher = async () => new Response('not json', { status: 200 })
    await expect(anthropicProvider(config, { fetcher }).complete({ prompt: 'q' }))
      .rejects.toMatchObject({ statusCode: 502, code: 'ai_provider_upstream_error' })
  })

  it('the key is never present anywhere in a thrown error, however it fails', async () => {
    const scenarios = [
      async () => new Response(`error mentioning ${FAKE_KEY}`, { status: 500 }),
      async (): Promise<Response> => { throw new Error(`network error near ${FAKE_KEY}`) },
    ]
    for (const fetcher of scenarios) {
      let caught: unknown
      try {
        await anthropicProvider(config, { fetcher }).complete({ prompt: 'q' })
      } catch (e) {
        caught = e
      }
      expect(JSON.stringify(caught, Object.getOwnPropertyNames(caught as object))).not.toContain(FAKE_KEY)
    }
  })
})

describe('openaiProvider', () => {
  const config: AIProviderConfig = { provider: 'openai', apiKey: FAKE_KEY, model: 'gpt-x' }

  it('sends the key, model and prompt and parses a Chat Completions response', async () => {
    let capturedUrl = '', capturedInit: RequestInit | undefined
    const fetcher = async (url: string, init: RequestInit) => {
      capturedUrl = url; capturedInit = init
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'the answer' } }],
        usage: { prompt_tokens: 5, completion_tokens: 7 },
      }), { status: 200 })
    }
    const result = await openaiProvider(config, { fetcher }).complete({ prompt: 'what is X?', context: 'ctx' })

    expect(result).toEqual({ text: 'the answer', inputTokens: 5, outputTokens: 7 })
    expect(capturedUrl).toBe('https://api.openai.com/v1/chat/completions')
    const headers = capturedInit!.headers as Record<string, string>
    expect(headers.authorization).toBe(`Bearer ${FAKE_KEY}`)
    const body = JSON.parse(capturedInit!.body as string)
    expect(body.model).toBe('gpt-x')
    expect(body.messages).toEqual([{ role: 'system', content: 'ctx' }, { role: 'user', content: 'what is X?' }])
  })

  it('omits the system message entirely when no context is given', async () => {
    let capturedInit: RequestInit | undefined
    const fetcher = async (_u: string, init: RequestInit) => {
      capturedInit = init
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
    }
    await openaiProvider(config, { fetcher }).complete({ prompt: 'q' })
    const body = JSON.parse(capturedInit!.body as string)
    expect(body.messages).toEqual([{ role: 'user', content: 'q' }])
  })

  it('an unset model throws a configuration error before any network call', async () => {
    let called = false
    const fetcher = async (): Promise<Response> => { called = true; throw new Error('should never be called') }
    const noModel: AIProviderConfig = { provider: 'openai', apiKey: FAKE_KEY }
    await expect(openaiProvider(noModel, { fetcher }).complete({ prompt: 'q' }))
      .rejects.toMatchObject({ statusCode: 500, code: 'ai_provider_no_model' })
    expect(called).toBe(false)
  })

  it('maps a non-2xx response to a 502 without the key or the upstream body', async () => {
    const fetcher = async () => new Response(JSON.stringify({ error: `invalid_api_key ${FAKE_KEY}` }), { status: 401 })
    let caught: unknown
    try {
      await openaiProvider(config, { fetcher }).complete({ prompt: 'q' })
    } catch (e) {
      caught = e
    }
    expect(caught).toMatchObject({ statusCode: 502, code: 'ai_provider_upstream_error' })
    expect(JSON.stringify(caught, Object.getOwnPropertyNames(caught as object))).not.toContain(FAKE_KEY)
  })
})

// Uses the default fetch path with `globalThis.fetch` stubbed to never settle.
describe('request timeout', () => {
  it('aborts a hung upstream at timeoutMs', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = ((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted', 'AbortError')))
    })) as typeof fetch
    try {
      const config: AIProviderConfig = { provider: 'anthropic', apiKey: FAKE_KEY, model: 'claude-x' }
      const started = Date.now()
      await expect(anthropicProvider(config, { timeoutMs: 50 }).complete({ prompt: 'q' }))
        .rejects.toMatchObject({ statusCode: 502, code: 'ai_provider_upstream_error' })
      expect(Date.now() - started).toBeLessThan(2000)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

// A fetcher that answers 401 unless the key header is right.
describe('API key header', () => {
  it('anthropic succeeds with the right x-api-key and gets 401 without it', async () => {
    const fetcher = async (_u: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>
      if (headers['x-api-key'] !== FAKE_KEY) return new Response('{}', { status: 401 })
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }), { status: 200 })
    }
    const withKey: AIProviderConfig = { provider: 'anthropic', apiKey: FAKE_KEY, model: 'claude-x' }
    const withoutKey: AIProviderConfig = { provider: 'anthropic', apiKey: 'wrong-key', model: 'claude-x' }
    await expect(anthropicProvider(withKey, { fetcher }).complete({ prompt: 'q' })).resolves.toMatchObject({ text: 'ok' })
    await expect(anthropicProvider(withoutKey, { fetcher }).complete({ prompt: 'q' })).rejects.toMatchObject({ statusCode: 502 })
  })

  it('openai succeeds with the right Bearer token and gets 401 without it', async () => {
    const fetcher = async (_u: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>
      if (headers.authorization !== `Bearer ${FAKE_KEY}`) return new Response('{}', { status: 401 })
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
    }
    const withKey: AIProviderConfig = { provider: 'openai', apiKey: FAKE_KEY, model: 'gpt-x' }
    const withoutKey: AIProviderConfig = { provider: 'openai', apiKey: 'wrong-key', model: 'gpt-x' }
    await expect(openaiProvider(withKey, { fetcher }).complete({ prompt: 'q' })).resolves.toMatchObject({ text: 'ok' })
    await expect(openaiProvider(withoutKey, { fetcher }).complete({ prompt: 'q' })).rejects.toMatchObject({ statusCode: 502 })
  })
})

describe('geminiProvider', () => {
  const config: AIProviderConfig = { provider: 'gemini', apiKey: FAKE_KEY, model: 'gemini-x' }

  it('sends the key in the Authorization header, not the URL', async () => {
    let capturedUrl = '', capturedInit: RequestInit | undefined
    const fetcher = async (url: string, init: RequestInit) => {
      capturedUrl = url; capturedInit = init
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 2 } }), { status: 200 })
    }
    const result = await geminiProvider(config, { fetcher }).complete({ prompt: 'q' })
    expect(result).toEqual({ text: 'ok', inputTokens: 1, outputTokens: 2 })
    expect(capturedUrl).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
    expect(capturedUrl).not.toContain(FAKE_KEY) // never in the URL
    const headers = capturedInit!.headers as Record<string, string>
    expect(headers.authorization).toBe(`Bearer ${FAKE_KEY}`)
  })

  it('an unset model throws a configuration error before any network call', async () => {
    let called = false
    const fetcher = async (): Promise<Response> => { called = true; throw new Error('should never be called') }
    const noModel: AIProviderConfig = { provider: 'gemini', apiKey: FAKE_KEY }
    await expect(geminiProvider(noModel, { fetcher }).complete({ prompt: 'q' })).rejects.toMatchObject({ statusCode: 500, code: 'ai_provider_no_model' })
    expect(called).toBe(false)
  })
})

describe('openaiCompatibleProvider', () => {
  const config: AIProviderConfig = { provider: 'openai-compatible', apiKey: FAKE_KEY, model: 'llama3', baseUrl: 'http://localhost:11434/v1' }

  it('requires a base_url, thrown eagerly at construction', () => {
    const noBaseUrl: AIProviderConfig = { provider: 'openai-compatible', apiKey: FAKE_KEY, model: 'llama3' }
    expect(() => openaiCompatibleProvider(noBaseUrl, { fetcher: async () => new Response('{}') })).toThrow(/base_url/)
  })

  describe('complete()', () => {
    it('sends the request to config.baseUrl + /chat/completions', async () => {
      let capturedUrl = '', capturedInit: RequestInit | undefined
      const fetcher = async (url: string, init: RequestInit) => {
        capturedUrl = url; capturedInit = init
        return new Response(JSON.stringify({ choices: [{ message: { content: 'the answer' } }], usage: { prompt_tokens: 5, completion_tokens: 7 } }), { status: 200 })
      }
      const result = await openaiCompatibleProvider(config, { fetcher }).complete({ prompt: 'what is X?', context: 'ctx' })
      expect(result).toEqual({ text: 'the answer', inputTokens: 5, outputTokens: 7 })
      expect(capturedUrl).toBe('http://localhost:11434/v1/chat/completions')
      const headers = capturedInit!.headers as Record<string, string>
      expect(headers.authorization).toBe(`Bearer ${FAKE_KEY}`)
      const body = JSON.parse(capturedInit!.body as string)
      expect(body.model).toBe('llama3')
      expect(body.messages).toEqual([{ role: 'system', content: 'ctx' }, { role: 'user', content: 'what is X?' }])
    })

    it('strips a trailing slash from base_url before joining the path', async () => {
      const trailing: AIProviderConfig = { ...config, baseUrl: 'http://localhost:11434/v1/' }
      let capturedUrl = ''
      const fetcher = async (url: string) => { capturedUrl = url; return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }) }
      await openaiCompatibleProvider(trailing, { fetcher }).complete({ prompt: 'q' })
      expect(capturedUrl).toBe('http://localhost:11434/v1/chat/completions')
    })

    it('an unset model throws a configuration error before any network call', async () => {
      let called = false
      const fetcher = async (): Promise<Response> => { called = true; throw new Error('should never be called') }
      const noModel: AIProviderConfig = { provider: 'openai-compatible', apiKey: FAKE_KEY, baseUrl: 'http://localhost:11434/v1' }
      await expect(openaiCompatibleProvider(noModel, { fetcher }).complete({ prompt: 'q' })).rejects.toMatchObject({ statusCode: 500, code: 'ai_provider_no_model' })
      expect(called).toBe(false)
    })

    it('maps a non-2xx response to a 502 without the key or the upstream body', async () => {
      const fetcher = async () => new Response(JSON.stringify({ error: `bad ${FAKE_KEY}` }), { status: 401 })
      let caught: unknown
      try { await openaiCompatibleProvider(config, { fetcher }).complete({ prompt: 'q' }) } catch (e) { caught = e }
      expect(caught).toMatchObject({ statusCode: 502, code: 'ai_provider_upstream_error' })
      expect(JSON.stringify(caught, Object.getOwnPropertyNames(caught as object))).not.toContain(FAKE_KEY)
    })
  })

  describe('stream()', () => {
    function sseFetcher(lines: string[]): (url: string, init: RequestInit) => Promise<Response> {
      return async () => new Response(
        new ReadableStream({ start(c) { for (const l of lines) c.enqueue(new TextEncoder().encode(l)); c.close() } }),
        { status: 200 },
      )
    }
    it('yields delta events and a final done with usage, same wire shape as openaiProvider', async () => {
      const fetcher = sseFetcher([
        'data: {"choices":[{"delta":{"content":"hel"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
        'data: {"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\n',
        'data: [DONE]\n\n',
      ])
      const events = []
      for await (const e of openaiCompatibleProvider(config, { fetcher }).stream!({ prompt: 'q' })) events.push(e)
      expect(events).toEqual([
        { type: 'delta', text: 'hel' },
        { type: 'delta', text: 'lo' },
        { type: 'done', inputTokens: 3, outputTokens: 4 },
      ])
    })
  })

  describe('runWithTools()', () => {
    const tool: AIToolDef = { name: 'search', description: 'search', inputSchema: { type: 'object' } }

    it('runs one tool call and then ends the turn', async () => {
      let call = 0
      const fetcher = async (): Promise<Response> => {
        call++
        if (call === 1) {
          return new Response(new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"search","arguments":"{}"}}]}}]}\n\n'))
              c.enqueue(new TextEncoder().encode('data: {"choices":[{"finish_reason":"tool_calls"}]}\n\n'))
              c.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
              c.close()
            },
          }), { status: 200 })
        }
        return new Response(new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n'))
            c.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
            c.close()
          },
        }), { status: 200 })
      }
      const executeTool = async () => ({ result: { ok: true }, isError: false })
      const events = []
      for await (const e of openaiCompatibleProvider(config, { fetcher }).runWithTools!({
        prompt: 'q', tools: [tool], executeTool, maxTurns: 5, deadlineMs: 5000,
      })) events.push(e)
      expect(events.some((e) => e.type === 'tool_call' && e.name === 'search')).toBe(true)
      expect(events.some((e) => e.type === 'tool_result')).toBe(true)
      const last = events.at(-1)
      expect(last?.type).toBe('done')
      expect((last as { stoppedReason: string }).stoppedReason).toBe('end_turn')
    })

    it('stops at max_turns', async () => {
      const fetcher = async (): Promise<Response> => new Response(new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"search","arguments":"{}"}}]}}]}\n\n'))
          c.enqueue(new TextEncoder().encode('data: {"choices":[{"finish_reason":"tool_calls"}]}\n\n'))
          c.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
          c.close()
        },
      }), { status: 200 })
      let toolCalls = 0
      const executeTool = async () => { toolCalls++; return { result: {}, isError: false } }
      const events = []
      for await (const e of openaiCompatibleProvider(config, { fetcher }).runWithTools!({
        prompt: 'q', tools: [tool], executeTool, maxTurns: 2, deadlineMs: 5000,
      })) events.push(e)
      const last = events.at(-1) as { type: string; stoppedReason: string }
      expect(last.stoppedReason).toBe('max_turns')
      expect(toolCalls).toBe(2)
    })
  })
})

describe('registerBuiltinAiProviders', () => {
  afterEach(() => resetAIProviderFactory())

  it('registers a factory that builds the right adapter for each provider', () => {
    registerBuiltinAiProviders()
    const factory = getAIProviderFactory()
    expect(factory).not.toBeNull()
    const anthropic = factory!({ provider: 'anthropic', apiKey: 'k', model: 'm' })
    const openai = factory!({ provider: 'openai', apiKey: 'k', model: 'm' })
    const gemini = factory!({ provider: 'gemini', apiKey: 'k', model: 'm' })
    expect(anthropic.name).toBe('anthropic')
    expect(openai.name).toBe('openai')
    expect(gemini.name).toBe('gemini')
  })

  it('the openai-compatible factory provides complete, stream and runWithTools', () => {
    registerBuiltinAiProviders()
    const factory = getAIProviderFactory()!
    const provider = factory({ provider: 'openai-compatible', apiKey: 'k', model: 'm', baseUrl: 'http://localhost:11434/v1' })
    expect(provider.name).toBe('openai-compatible')
    expect(typeof provider.complete).toBe('function')
    expect(typeof provider.stream).toBe('function')
    expect(typeof provider.runWithTools).toBe('function')
  })

  it('an openai-compatible config with no base_url throws at construction', () => {
    registerBuiltinAiProviders()
    const factory = getAIProviderFactory()!
    expect(() => factory({ provider: 'openai-compatible', apiKey: 'k', model: 'm' })).toThrow(/base_url/)
  })
})
