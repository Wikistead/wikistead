import type { AIProvider, AIProviderConfig, AIStreamEvent, AIToolLoopInput, AIToolLoopEvent, AIToolDef } from '@wikistead/hooks'
import { registerAIProviderFactory } from '@wikistead/hooks'
import { aiToolLoopRoundTripDuration, aiToolLoopStoppedReasonTotal } from '../metrics.js'
import { streamingCustomEndpointFetch } from '../safe-fetch.js'
import { AI_CUSTOM_ENDPOINT_ALLOWED } from './custom-endpoint-flag.js'

// Anthropic/OpenAI adapters for BYOK. Constraints:
//   1. Bare `fetch`, no SDK dependency.
//   2. `model` comes from config only. An unset model is a configuration error.
//   3. Any upstream failure (network, timeout, non-2xx) becomes one generic error with
//      `statusCode: 502` that carries neither the key nor the upstream body, which could echo the
//      prompt or a key fragment.
//   4. The request timeout covers the wait for response headers, not the body read. A slow body is
//      bounded only by undici's own timeout. The hosts are fixed, so this is a robustness gap only.
//
// The fixed-host adapters (Anthropic, OpenAI, Gemini) have no SSRF surface. Only `openai-compatible`
// uses `config.baseUrl`, and only through the SSRF guard.

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>

const DEFAULT_TIMEOUT_MS = 30_000

// Custom endpoints (Ollama, vLLM, ...) are often local and slow to first token, so they get a longer
// timeout than the hosted APIs. Still finite.
const CUSTOM_ENDPOINT_TIMEOUT_MS = 120_000
// A byte cap on the whole response body, separate from the deadline.
const CUSTOM_ENDPOINT_MAX_BYTES = 8 * 1024 * 1024

async function defaultFetch(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: ctrl.signal })
  } finally {
    clearTimeout(timer)
  }
}

// Like defaultFetch, but the abort timer is not cleared once headers arrive: a stream's cost is the
// whole body, so the caller clears the timer when the generator finishes or is abandoned.
function streamingFetch(url: string, init: RequestInit, timeoutMs: number): { res: Promise<Response>; clear: () => void } {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  return { res: fetch(url, { ...init, signal: ctrl.signal }), clear: () => clearTimeout(timer) }
}

// Shared by both `stream()` implementations: an injected test fetcher is used as-is. Otherwise
// streamingFetch keeps the abort timer running for the whole body read.
async function openStream(url: string, init: RequestInit, opts: { fetcher?: Fetcher; timeoutMs?: number }): Promise<{ res: Response; clear: () => void }> {
  if (opts.fetcher) {
    try {
      return { res: await opts.fetcher(url, init), clear: () => {} }
    } catch {
      throw upstreamError()
    }
  }
  const { res, clear } = streamingFetch(url, init, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  try {
    return { res: await res, clear }
  } catch {
    clear()
    throw upstreamError()
  }
}

// A malformed SSE data line is treated as "no data" instead of failing the stream. A dropped
// connection is still an error (readSSE throws for that).
function tryParse<T>(data: string): T | undefined {
  try {
    return JSON.parse(data) as T
  } catch {
    return undefined
  }
}

// Minimal SSE reader over a fetch Response body. Yields `{event, data}` pairs, where `event` defaults to
// 'message'. OpenAI's `data: [DONE]` terminator is passed through for callers to recognise.
async function* readSSE(res: Response): AsyncGenerator<{ event: string; data: string }> {
  const reader = res.body?.getReader()
  if (!reader) throw upstreamError() // no body to stream
  const decoder = new TextDecoder()
  let buf = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let sep: number
      while ((sep = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, sep)
        buf = buf.slice(sep + 2)
        let event = 'message'
        const dataLines: string[] = []
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim()
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
        }
        if (dataLines.length) yield { event, data: dataLines.join('\n') }
      }
    }
  } catch {
    throw upstreamError() // a connection drop mid-stream is the same generic upstream failure
  } finally {
    reader.releaseLock()
  }
}

// The only error the adapters throw for upstream failures: no `cause`, response body, or request
// headers. Fastify's default error handler maps `statusCode: 502` to the response.
function upstreamError(): Error {
  return Object.assign(new Error('AI provider upstream error'), { statusCode: 502, code: 'ai_provider_upstream_error' })
}

// The `catch` clauses below never bind the error. A key containing CRLF makes undici reject with a
// TypeError whose message includes the header value, i.e. the key, so any use of the caught error
// (as `cause`, in a log) would leak it. Redact before using it if a cause is ever needed.

function requireModel(config: AIProviderConfig): string {
  if (!config.model || !config.model.trim()) {
    // A misconfiguration, kept distinct from an upstream failure so a log shows which.
    throw Object.assign(new Error('AI provider is not fully configured: no model is set'), {
      statusCode: 500, code: 'ai_provider_no_model',
    })
  }
  return config.model
}

interface AnthropicMessagesResponse {
  content?: Array<{ type: string; text?: string }>
  usage?: { input_tokens?: number; output_tokens?: number }
}

type AnthropicContentBlock = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown }

export function anthropicProvider(config: AIProviderConfig, opts: { fetcher?: Fetcher; timeoutMs?: number } = {}): AIProvider {
  const fetcher = opts.fetcher ?? ((u: string, i: RequestInit) => defaultFetch(u, i, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS))
  return {
    name: 'anthropic',
    async complete({ prompt, context }) {
      const model = requireModel(config)
      let res: Response
      try {
        res = await fetcher('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'x-api-key': config.apiKey,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model,
            max_tokens: 4096,
            ...(context ? { system: context } : {}),
            messages: [{ role: 'user', content: prompt }],
          }),
        })
      } catch {
        throw upstreamError() // network failure or the fetcher's own timeout abort
      }
      if (!res.ok) throw upstreamError() // never read the error body (constraint 3)
      let body: AnthropicMessagesResponse
      try {
        body = await res.json() as AnthropicMessagesResponse
      } catch {
        throw upstreamError() // a 2xx with an unparseable body is still not usable
      }
      const text = (body.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('')
      const { input_tokens: inputTokens, output_tokens: outputTokens } = body.usage ?? {}
      return inputTokens != null && outputTokens != null ? { text, inputTokens, outputTokens } : { text }
    },
    // Same request with `stream: true`. input_tokens arrives on `message_start`, output_tokens on the
    // final `message_delta`, text on `content_block_delta` with `delta.type` `text_delta`.
    async *stream({ prompt, context }) {
      const model = requireModel(config)
      const url = 'https://api.anthropic.com/v1/messages'
      const init: RequestInit = {
        method: 'POST',
        headers: { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          max_tokens: 4096,
          stream: true,
          ...(context ? { system: context } : {}),
          messages: [{ role: 'user', content: prompt }],
        }),
      }
      const { res, clear } = await openStream(url, init, opts)
      if (!res.ok) { clear(); throw upstreamError() }
      let inputTokens: number | undefined, outputTokens: number | undefined
      try {
        for await (const { event, data } of readSSE(res)) {
          if (event === 'content_block_delta') {
            const parsed = tryParse<{ delta?: { type?: string; text?: string } }>(data)
            if (parsed?.delta?.type === 'text_delta' && parsed.delta.text) yield { type: 'delta', text: parsed.delta.text }
          } else if (event === 'message_start') {
            inputTokens = tryParse<{ message?: { usage?: { input_tokens?: number } } }>(data)?.message?.usage?.input_tokens
          } else if (event === 'message_delta') {
            outputTokens = tryParse<{ usage?: { output_tokens?: number } }>(data)?.usage?.output_tokens
          }
        }
      } finally {
        clear()
      }
      yield inputTokens != null && outputTokens != null ? { type: 'done', inputTokens, outputTokens } : { type: 'done' }
    },
    // Tool loop: model → tool request → execute → result → repeat, bounded by maxTurns/deadlineMs
    // (both required). A streamed `tool_use` block triggers execution. The next request carries that
    // block back followed by a user-role tool_result block (Anthropic has no "tool" role).
    async *runWithTools({ prompt, context, history, tools, executeTool, maxTurns, deadlineMs }) {
      const model = requireModel(config)
      const url = 'https://api.anthropic.com/v1/messages'
      const deadline = Date.now() + deadlineMs
      // Earlier turns of the conversation, as ordinary user/assistant messages.
      const messages: unknown[] = [...(history ?? []).map((h) => ({ role: h.role, content: h.text })), { role: 'user', content: prompt }]
      let totalInput = 0, totalOutput = 0, sawInput = false, sawOutput = false
      const toolDecls = tools.map((t: AIToolDef) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }))

      for (let turn = 1; ; turn++) {
        if (turn > maxTurns) { yield done('max_turns', turn - 1); return }
        if (Date.now() > deadline) { yield done('deadline', turn - 1); return }

        const init: RequestInit = {
          method: 'POST',
          headers: { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
          body: JSON.stringify({ model, max_tokens: 4096, stream: true, tools: toolDecls, ...(context ? { system: context } : {}), messages }),
        }
        const turnStart = Date.now()
        const { res, clear } = await openStream(url, init, opts)
        if (!res.ok) { clear(); throw upstreamError() }

        // Per-index content blocks: text accumulates its string, tool_use its partial_json fragments.
        const blocks = new Map<number, { kind: 'text'; text: string } | { kind: 'tool_use'; id: string; name: string; jsonBuf: string }>()
        let stopReason = ''
        // Anthropic's usage numbers are cumulative per message, so the last value wins and is added to
        // the running total once, after the turn's stream ends.
        let turnInput: number | undefined, turnOutput: number | undefined
        try {
          for await (const { event, data } of readSSE(res)) {
            if (event === 'message_start') {
              const n = tryParse<{ message?: { usage?: { input_tokens?: number } } }>(data)?.message?.usage?.input_tokens
              if (n != null) turnInput = n
            } else if (event === 'content_block_start') {
              const parsed = tryParse<{ index?: number; content_block?: { type?: string; id?: string; name?: string } }>(data)
              if (parsed?.index == null || !parsed.content_block) continue
              if (parsed.content_block.type === 'text') blocks.set(parsed.index, { kind: 'text', text: '' })
              else if (parsed.content_block.type === 'tool_use') blocks.set(parsed.index, { kind: 'tool_use', id: parsed.content_block.id ?? '', name: parsed.content_block.name ?? '', jsonBuf: '' })
            } else if (event === 'content_block_delta') {
              const parsed = tryParse<{ index?: number; delta?: { type?: string; text?: string; partial_json?: string } }>(data)
              if (parsed?.index == null) continue
              const b = blocks.get(parsed.index)
              if (!b) continue
              if (b.kind === 'text' && parsed.delta?.type === 'text_delta' && parsed.delta.text) {
                b.text += parsed.delta.text
                yield { type: 'delta', text: parsed.delta.text }
              } else if (b.kind === 'tool_use' && parsed.delta?.type === 'input_json_delta' && parsed.delta.partial_json) {
                b.jsonBuf += parsed.delta.partial_json
              }
            } else if (event === 'message_delta') {
              const parsed = tryParse<{ delta?: { stop_reason?: string }; usage?: { output_tokens?: number } }>(data)
              if (parsed?.delta?.stop_reason) stopReason = parsed.delta.stop_reason
              if (parsed?.usage?.output_tokens != null) turnOutput = parsed.usage.output_tokens
            }
          }
        } finally {
          clear()
        }
        aiToolLoopRoundTripDuration.observe({ provider: 'anthropic' }, (Date.now() - turnStart) / 1000)
        if (turnInput != null) { totalInput += turnInput; sawInput = true }
        if (turnOutput != null) { totalOutput += turnOutput; sawOutput = true }

        if (stopReason !== 'tool_use') { yield done('end_turn', turn); return }

        const ordered = [...blocks.entries()].sort(([a], [b]) => a - b).map(([, b]) => b)
        const assistantContent: AnthropicContentBlock[] = ordered.map((b) =>
          b.kind === 'text' ? { type: 'text', text: b.text } : { type: 'tool_use', id: b.id, name: b.name, input: tryParse(b.jsonBuf || '{}') ?? {} })
        messages.push({ role: 'assistant', content: assistantContent })

        const toolResultBlocks: unknown[] = []
        for (const block of assistantContent) {
          if (block.type !== 'tool_use') continue
          // Yield tool_call before running the tool so the UI can show progress.
          yield { type: 'tool_call', id: block.id, name: block.name, args: block.input as Record<string, unknown> }
          const { result, isError, abortLoop } = await executeTool(block.name, block.input as Record<string, unknown>)
          yield { type: 'tool_result', id: block.id, name: block.name, result, isError }
          // An authorization refusal ends the invocation and is not returned to the model as a tool result.
          if (abortLoop) { yield done('authz_denied', turn); return }
          toolResultBlocks.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(result), is_error: isError })
        }
        messages.push({ role: 'user', content: toolResultBlocks })
      }

      function done(stoppedReason: 'end_turn' | 'max_turns' | 'deadline' | 'authz_denied', turns: number): AIToolLoopEvent {
        aiToolLoopStoppedReasonTotal.inc({ provider: 'anthropic', stopped_reason: stoppedReason })
        return {
          type: 'done',
          ...(sawInput ? { inputTokens: totalInput } : {}),
          ...(sawOutput ? { outputTokens: totalOutput } : {}),
          turns,
          stoppedReason,
        }
      }
    },
  }
}

interface OpenAIChatResponse {
  choices?: Array<{ message?: { content?: string } }>
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

export function openaiProvider(config: AIProviderConfig, opts: { fetcher?: Fetcher; timeoutMs?: number } = {}): AIProvider {
  const fetcher = opts.fetcher ?? ((u: string, i: RequestInit) => defaultFetch(u, i, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS))
  return {
    name: 'openai',
    async complete({ prompt, context }) {
      const model = requireModel(config)
      let res: Response
      try {
        res = await fetcher('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${config.apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model,
            messages: [
              ...(context ? [{ role: 'system', content: context }] : []),
              { role: 'user', content: prompt },
            ],
          }),
        })
      } catch {
        throw upstreamError()
      }
      if (!res.ok) throw upstreamError()
      let body: OpenAIChatResponse
      try {
        body = await res.json() as OpenAIChatResponse
      } catch {
        throw upstreamError()
      }
      const text = body.choices?.[0]?.message?.content ?? ''
      const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = body.usage ?? {}
      return inputTokens != null && outputTokens != null ? { text, inputTokens, outputTokens } : { text }
    },
    // `stream_options.include_usage` makes OpenAI send a final chunk with usage. Without it there is
    // no metering. The stream ends with the literal `[DONE]`.
    async *stream({ prompt, context }) {
      const model = requireModel(config)
      const url = 'https://api.openai.com/v1/chat/completions'
      const init: RequestInit = {
        method: 'POST',
        headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: true,
          stream_options: { include_usage: true },
          messages: [
            ...(context ? [{ role: 'system', content: context }] : []),
            { role: 'user', content: prompt },
          ],
        }),
      }
      const { res, clear } = await openStream(url, init, opts)
      if (!res.ok) { clear(); throw upstreamError() }
      let inputTokens: number | undefined, outputTokens: number | undefined
      try {
        for await (const { data } of readSSE(res)) {
          if (data === '[DONE]') break
          const parsed = tryParse<{
            choices?: Array<{ delta?: { content?: string } }>
            usage?: { prompt_tokens?: number; completion_tokens?: number }
          }>(data)
          const delta = parsed?.choices?.[0]?.delta?.content
          if (delta) yield { type: 'delta', text: delta }
          if (parsed?.usage) { inputTokens = parsed.usage.prompt_tokens; outputTokens = parsed.usage.completion_tokens }
        }
      } finally {
        clear()
      }
      yield inputTokens != null && outputTokens != null ? { type: 'done', inputTokens, outputTokens } : { type: 'done' }
    },
    // OpenAI tool calling: `delta.tool_calls[]` fragments (id/name once per index, arguments streamed
    // as a JSON string), ending with `finish_reason: 'tool_calls'`. Results go back as `role: 'tool'`.
    async *runWithTools({ prompt, context, history, tools, executeTool, maxTurns, deadlineMs }) {
      const model = requireModel(config)
      const url = 'https://api.openai.com/v1/chat/completions'
      const deadline = Date.now() + deadlineMs
      // Earlier turns of the conversation, between the system context and the current prompt.
      const messages: unknown[] = [
        ...(context ? [{ role: 'system', content: context }] : []),
        ...(history ?? []).map((h) => ({ role: h.role, content: h.text })),
        { role: 'user', content: prompt },
      ]
      let totalInput = 0, totalOutput = 0, sawInput = false, sawOutput = false
      const toolDecls = tools.map((t: AIToolDef) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }))

      for (let turn = 1; ; turn++) {
        if (turn > maxTurns) { yield done('max_turns', turn - 1); return }
        if (Date.now() > deadline) { yield done('deadline', turn - 1); return }

        const init: RequestInit = {
          method: 'POST',
          headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model, stream: true, stream_options: { include_usage: true }, tools: toolDecls, max_completion_tokens: 4096, messages }),
        }
        const turnStart = Date.now()
        const { res, clear } = await openStream(url, init, opts)
        if (!res.ok) { clear(); throw upstreamError() }

        let text = ''
        // Per-index tool calls: `id`/`function.name` arrive once, `function.arguments` in chunks.
        const calls = new Map<number, { id: string; name: string; argsBuf: string }>()
        let finishReason = ''
        try {
          for await (const { data } of readSSE(res)) {
            if (data === '[DONE]') break
            const parsed = tryParse<{
              choices?: Array<{ delta?: { content?: string; tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }> }; finish_reason?: string }>
              usage?: { prompt_tokens?: number; completion_tokens?: number }
            }>(data)
            const choice = parsed?.choices?.[0]
            if (choice?.delta?.content) { text += choice.delta.content; yield { type: 'delta', text: choice.delta.content } }
            for (const tc of choice?.delta?.tool_calls ?? []) {
              const existing = calls.get(tc.index) ?? { id: '', name: '', argsBuf: '' }
              if (tc.id) existing.id = tc.id
              if (tc.function?.name) existing.name = tc.function.name
              if (tc.function?.arguments) existing.argsBuf += tc.function.arguments
              calls.set(tc.index, existing)
            }
            if (choice?.finish_reason) finishReason = choice.finish_reason
            if (parsed?.usage) {
              if (parsed.usage.prompt_tokens != null) { totalInput += parsed.usage.prompt_tokens; sawInput = true }
              if (parsed.usage.completion_tokens != null) { totalOutput += parsed.usage.completion_tokens; sawOutput = true }
            }
          }
        } finally {
          clear()
        }
        aiToolLoopRoundTripDuration.observe({ provider: 'openai' }, (Date.now() - turnStart) / 1000)

        if (finishReason !== 'tool_calls' || calls.size === 0) { yield done('end_turn', turn); return }

        const orderedCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c)
        messages.push({
          role: 'assistant',
          content: text || null,
          tool_calls: orderedCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.argsBuf } })),
        })

        for (const c of orderedCalls) {
          const args = tryParse<Record<string, unknown>>(c.argsBuf || '{}') ?? {}
          // Yield tool_call before execution, as in the Anthropic branch.
          yield { type: 'tool_call', id: c.id, name: c.name, args }
          const { result, isError, abortLoop } = await executeTool(c.name, args)
          yield { type: 'tool_result', id: c.id, name: c.name, result, isError }
          if (abortLoop) { yield done('authz_denied', turn); return }
          messages.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(result) })
        }
      }

      function done(stoppedReason: 'end_turn' | 'max_turns' | 'deadline' | 'authz_denied', turns: number): AIToolLoopEvent {
        aiToolLoopStoppedReasonTotal.inc({ provider: 'openai', stopped_reason: stoppedReason })
        return {
          type: 'done',
          ...(sawInput ? { inputTokens: totalInput } : {}),
          ...(sawOutput ? { outputTokens: totalOutput } : {}),
          turns,
          stoppedReason,
        }
      }
    },
  }
}

// Gemini through its fixed OpenAI-compatible endpoint, so no SSRF surface. The request shape matches
// openaiProvider's. The key goes in the Authorization header, never the URL.
export function geminiProvider(config: AIProviderConfig, opts: { fetcher?: Fetcher; timeoutMs?: number } = {}): AIProvider {
  const fetcher = opts.fetcher ?? ((u: string, i: RequestInit) => defaultFetch(u, i, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS))
  const url = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'
  return {
    name: 'gemini',
    async complete({ prompt, context }) {
      const model = requireModel(config)
      let res: Response
      try {
        res = await fetcher(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model,
            messages: [...(context ? [{ role: 'system', content: context }] : []), { role: 'user', content: prompt }],
          }),
        })
      } catch {
        throw upstreamError()
      }
      if (!res.ok) throw upstreamError()
      let body: OpenAIChatResponse
      try {
        body = await res.json() as OpenAIChatResponse
      } catch {
        throw upstreamError()
      }
      const text = body.choices?.[0]?.message?.content ?? ''
      const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = body.usage ?? {}
      return inputTokens != null && outputTokens != null ? { text, inputTokens, outputTokens } : { text }
    },
  }
}

interface OpenAICompatibleChatResponse {
  choices?: Array<{ message?: { content?: string } }>
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

// `openai-compatible`: an admin-supplied base URL (Ollama, vLLM, LiteLLM, LM Studio, OpenRouter, ...),
// allowed only when the operator enables custom endpoints (ai/custom-endpoint-flag.ts), with every
// request going through the SSRF guard. It duplicates openaiProvider for complete/stream/runWithTools
// so the fixed-host adapters stay untouched. It differs only in the URL and the metrics label.
// `opts.fetcher` is required because there is no safe default fetch for an admin-supplied URL.
export function openaiCompatibleProvider(config: AIProviderConfig, opts: { fetcher: Fetcher }): AIProvider {
  if (!config.baseUrl) throw Object.assign(new Error('openai-compatible provider requires a base_url'), { statusCode: 500 })
  const url = `${config.baseUrl.replace(/\/$/, '')}/chat/completions`
  const fetcher = opts.fetcher
  return {
    name: 'openai-compatible',
    async complete({ prompt, context }) {
      const model = requireModel(config)
      let res: Response
      try {
        res = await fetcher(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model,
            messages: [...(context ? [{ role: 'system', content: context }] : []), { role: 'user', content: prompt }],
          }),
        })
      } catch {
        throw upstreamError()
      }
      if (!res.ok) throw upstreamError()
      let body: OpenAICompatibleChatResponse
      try {
        body = await res.json() as OpenAICompatibleChatResponse
      } catch {
        throw upstreamError()
      }
      const text = body.choices?.[0]?.message?.content ?? ''
      const { prompt_tokens: inputTokens, completion_tokens: outputTokens } = body.usage ?? {}
      return inputTokens != null && outputTokens != null ? { text, inputTokens, outputTokens } : { text }
    },
    async *stream({ prompt, context }) {
      const model = requireModel(config)
      const init: RequestInit = {
        method: 'POST',
        headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model, stream: true, stream_options: { include_usage: true },
          messages: [...(context ? [{ role: 'system', content: context }] : []), { role: 'user', content: prompt }],
        }),
      }
      const { res, clear } = await openStream(url, init, opts)
      if (!res.ok) { clear(); throw upstreamError() }
      let inputTokens: number | undefined, outputTokens: number | undefined
      try {
        for await (const { data } of readSSE(res)) {
          if (data === '[DONE]') break
          const parsed = tryParse<{
            choices?: Array<{ delta?: { content?: string } }>
            usage?: { prompt_tokens?: number; completion_tokens?: number }
          }>(data)
          const delta = parsed?.choices?.[0]?.delta?.content
          if (delta) yield { type: 'delta', text: delta }
          if (parsed?.usage) { inputTokens = parsed.usage.prompt_tokens; outputTokens = parsed.usage.completion_tokens }
        }
      } finally {
        clear()
      }
      yield inputTokens != null && outputTokens != null ? { type: 'done', inputTokens, outputTokens } : { type: 'done' }
    },
    async *runWithTools({ prompt, context, history, tools, executeTool, maxTurns, deadlineMs }) {
      const model = requireModel(config)
      const deadline = Date.now() + deadlineMs
      const messages: unknown[] = [
        ...(context ? [{ role: 'system', content: context }] : []),
        ...(history ?? []).map((h) => ({ role: h.role, content: h.text })),
        { role: 'user', content: prompt },
      ]
      let totalInput = 0, totalOutput = 0, sawInput = false, sawOutput = false
      const toolDecls = tools.map((t: AIToolDef) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }))

      for (let turn = 1; ; turn++) {
        if (turn > maxTurns) { yield done('max_turns', turn - 1); return }
        if (Date.now() > deadline) { yield done('deadline', turn - 1); return }

        const init: RequestInit = {
          method: 'POST',
          headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model, stream: true, stream_options: { include_usage: true }, tools: toolDecls, max_completion_tokens: 4096, messages }),
        }
        const turnStart = Date.now()
        const { res, clear } = await openStream(url, init, opts)
        if (!res.ok) { clear(); throw upstreamError() }

        let text = ''
        const calls = new Map<number, { id: string; name: string; argsBuf: string }>()
        let finishReason = ''
        try {
          for await (const { data } of readSSE(res)) {
            if (data === '[DONE]') break
            const parsed = tryParse<{
              choices?: Array<{ delta?: { content?: string; tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }> }; finish_reason?: string }>
              usage?: { prompt_tokens?: number; completion_tokens?: number }
            }>(data)
            const choice = parsed?.choices?.[0]
            if (choice?.delta?.content) { text += choice.delta.content; yield { type: 'delta', text: choice.delta.content } }
            for (const tc of choice?.delta?.tool_calls ?? []) {
              const existing = calls.get(tc.index) ?? { id: '', name: '', argsBuf: '' }
              if (tc.id) existing.id = tc.id
              if (tc.function?.name) existing.name = tc.function.name
              if (tc.function?.arguments) existing.argsBuf += tc.function.arguments
              calls.set(tc.index, existing)
            }
            if (choice?.finish_reason) finishReason = choice.finish_reason
            if (parsed?.usage) {
              if (parsed.usage.prompt_tokens != null) { totalInput += parsed.usage.prompt_tokens; sawInput = true }
              if (parsed.usage.completion_tokens != null) { totalOutput += parsed.usage.completion_tokens; sawOutput = true }
            }
          }
        } finally {
          clear()
        }
        aiToolLoopRoundTripDuration.observe({ provider: 'openai-compatible' }, (Date.now() - turnStart) / 1000)

        if (finishReason !== 'tool_calls' || calls.size === 0) { yield done('end_turn', turn); return }

        const orderedCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c)
        messages.push({
          role: 'assistant',
          content: text || null,
          tool_calls: orderedCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.argsBuf } })),
        })

        for (const c of orderedCalls) {
          const args = tryParse<Record<string, unknown>>(c.argsBuf || '{}') ?? {}
          yield { type: 'tool_call', id: c.id, name: c.name, args }
          const { result, isError, abortLoop } = await executeTool(c.name, args)
          yield { type: 'tool_result', id: c.id, name: c.name, result, isError }
          if (abortLoop) { yield done('authz_denied', turn); return }
          messages.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(result) })
        }
      }

      function done(stoppedReason: 'end_turn' | 'max_turns' | 'deadline' | 'authz_denied', turns: number): AIToolLoopEvent {
        aiToolLoopStoppedReasonTotal.inc({ provider: 'openai-compatible', stopped_reason: stoppedReason })
        return {
          type: 'done',
          ...(sawInput ? { inputTokens: totalInput } : {}),
          ...(sawOutput ? { outputTokens: totalOutput } : {}),
          turns,
          stoppedReason,
        }
      }
    },
  }
}

// Registers the built-in providers. BYOK needs no optional module. Called once at
// startup from the server entry point.
export function registerBuiltinAiProviders(): void {
  registerAIProviderFactory((config: AIProviderConfig): AIProvider => {
    switch (config.provider) {
      case 'anthropic': return anthropicProvider(config)
      case 'openai': return openaiProvider(config)
      case 'gemini': return geminiProvider(config)
      case 'openai-compatible': {
        if (!config.baseUrl) throw Object.assign(new Error('openai-compatible provider requires a base_url'), { statusCode: 500 })
        const fetcher = streamingCustomEndpointFetch({
          allowPrivate: AI_CUSTOM_ENDPOINT_ALLOWED,
          timeoutMs: CUSTOM_ENDPOINT_TIMEOUT_MS,
          maxBytes: CUSTOM_ENDPOINT_MAX_BYTES,
        })
        return openaiCompatibleProvider(config, { fetcher })
      }
      default: { const _exhaustive: never = config.provider; throw Object.assign(new Error(`unrecognized AI provider: ${_exhaustive}`), { statusCode: 500 }) }
    }
  })
}
