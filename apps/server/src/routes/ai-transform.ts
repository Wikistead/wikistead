import type { FastifyInstance, FastifyReply } from 'fastify'
import { randomUUID } from 'node:crypto'
import { resolveEntitlements, decideAllowance, crossedThresholds } from '@wikistead/entitlements'
import { emit } from '@wikistead/events'
import { bumpRateBucket } from '../rate-limit.js'
import { hijackWithRelease } from '../hijack-release.js'
import { hasAiProviderConfig, getAIProviderForTenant } from '../ai/provider-resolver.js'
import { getUsage, currentPeriodStart, estimateTokens, recordThresholdAlert, recordUsage } from '../usage.js'
import { AI_TOKENS, recordAiSplitUsage } from '../usage-ai.js'
import { getTenantAiEnabled } from './ai.js'
import { problem, problemFromLegacy, tooManyRequests } from '../problem.js'
import { readIntEnv } from '../env-number.js'

// Selection toolbar transforms: one streamed provider call over the selected text. Providers'
// `stream()` never sends tools, so a prompt injection in the selection can only produce text.
const TRANSFORM_ACTIONS = ['improve', 'fix', 'shorten', 'lengthen', 'continue', 'summarize', 'explain', 'tone', 'translate'] as const
type TransformAction = (typeof TRANSFORM_ACTIONS)[number]
const PARAM_ACTIONS = new Set<TransformAction>(['tone', 'translate'])

const MAX_TRANSFORM_CHARS = 20_000
const MAX_PARAM_CHARS = 100
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/

// Instructions are fixed per action, and the only untrusted input is the selected text and the
// validated `param` (tone or target language).
function buildPrompt(action: TransformAction, text: string, param: string | undefined): string {
  const tail = (instruction: string) => `${instruction} Return only the result, with no preamble, no explanation, and no surrounding quotation marks.\n\n${text}`
  switch (action) {
    case 'improve': return tail('Improve the writing of the following text — clarity, flow, and word choice — while preserving its meaning.')
    case 'fix': return tail('Fix the spelling and grammar errors in the following text, changing nothing else.')
    case 'shorten': return tail('Make the following text more concise while preserving its meaning.')
    case 'lengthen': return tail('Expand the following text with more detail, in the same voice, while preserving its meaning.')
    case 'continue': return `Continue writing directly from where the following text leaves off, in the same voice and style. Return only the continuation (do not repeat the original text), with no preamble and no explanation.\n\n${text}`
    case 'summarize': return tail('Summarize the following text.')
    case 'explain': return tail('Explain the following text in plain language, for a reader unfamiliar with it.')
    case 'tone': return tail(`Rewrite the following text in a ${param} tone, preserving its meaning.`)
    case 'translate': return tail(`Translate the following text into ${param}.`)
  }
}

function sseSend(reply: FastifyReply, event: Record<string, unknown>) {
  reply.raw.write(`data: ${JSON.stringify(event)}\n\n`)
}

export async function aiTransformPlugin(app: FastifyInstance) {
  app.post<{ Body: { action?: string; text?: string; param?: string } }>('/ai/transform', async (req, reply) => {
    if (!req.user) return problem(reply, 403, 'members_only', 'forbidden') // defensive: never a guest
    if (!resolveEntitlements(req.tenant.plan).aiFeatures) return problem(reply, 403, 'ai_not_entitled', 'ai not available')
    if (!(await hasAiProviderConfig(req.db))) return problem(reply, 503, 'ai_not_configured', 'ai not configured')
    if (!(await getTenantAiEnabled(req.db))) return problem(reply, 403, 'ai_disabled', 'ai not enabled for this tenant')

    const action = req.body?.action as TransformAction | undefined
    if (!action || !TRANSFORM_ACTIONS.includes(action)) return problemFromLegacy(reply, 400, `action must be one of: ${TRANSFORM_ACTIONS.join(', ')}`)
    const text = typeof req.body?.text === 'string' ? req.body.text : ''
    if (!text.trim()) return problemFromLegacy(reply, 400, 'text is required')
    if (text.length > MAX_TRANSFORM_CHARS) return problemFromLegacy(reply, 400, 'text is too large')
    let param: string | undefined
    if (PARAM_ACTIONS.has(action)) {
      param = typeof req.body?.param === 'string' ? req.body.param.trim() : ''
      if (!param) return problemFromLegacy(reply, 400, `param is required for action '${action}'`)
      if (param.length > MAX_PARAM_CHARS) return problemFromLegacy(reply, 400, 'param is too large')
      if (CONTROL_CHAR_RE.test(param)) return problemFromLegacy(reply, 400, 'param must not contain control characters')
    }

    // Separate bucket from /ai/ask so the two surfaces do not starve each other.
    const ok = await bumpRateBucket(app.valkey, `ai-transform-rl:tenant:${req.tenant.id}`, AI_RATE_LIMIT_PER_TENANT, AI_RATE_LIMIT_WINDOW_S)
    if (!ok) {
      return tooManyRequests(reply, { code: 'ai_rate_limited', retryAfterS: AI_RATE_LIMIT_WINDOW_S, detail: 'ai rate limit exceeded' })
    }

    const resolved = await getAIProviderForTenant(req.db)
    if (!resolved) return problem(reply, 503, 'ai_not_configured', 'ai not configured')
    const provider = resolved.provider
    if (!provider.stream) return problemFromLegacy(reply, 500, 'ai provider does not support streaming')
    // Local const: the property narrowing does not carry into the closure below.
    const stream = provider.stream

    const period = currentPeriodStart()
    const allowance = resolveEntitlements(req.tenant.plan).aiTokenAllowance
    const usedBefore = await getUsage(req.db, AI_TOKENS, period)
    const byok = resolved.source === 'byok'
    if (!byok && !decideAllowance(usedBefore, allowance).allowed) {
      return problem(reply, 402, 'ai_allowance_reached', 'ai usage allowance reached for this period')
    }

    const prompt = buildPrompt(action, text, param)

    // Errors above are plain JSON. Only from here on is the response SSE. hijackWithRelease ensures
    // req.db.release() runs even if the stream throws.
    await hijackWithRelease(req, reply, async () => {
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      })

      let full = ''
      let inputTokens: number | undefined, outputTokens: number | undefined
      let failed = false
      try {
        for await (const ev of stream({ prompt })) {
          // Check `reply.raw`, never `req.raw`: the request stream is destroyed once the body is read.
          // app.inject() does not show this because its mock request has `autoDestroy: false`.
          if (reply.raw.destroyed) break // client disconnected
          if (ev.type === 'delta') { full += ev.text; sseSend(reply, { delta: ev.text }) }
          else { inputTokens = ev.inputTokens; outputTokens = ev.outputTokens }
        }
      } catch {
        failed = true
        // Generic message with no key or upstream body. Text already streamed stays applied in the
        // editor as a normal, undoable edit.
        sseSend(reply, { error: 'AI provider upstream error', code: 'ai_provider_upstream_error' })
      }

      // Meter even if the client disconnected, including before the first delta: the provider call
      // already went out. Skip only when the provider threw before producing any text, since that call
      // may never have completed upstream.
      if (full || !failed) {
        const id = randomUUID()
        // `const` copies so TypeScript keeps the narrowing from `split`.
        const finalInputTokens = inputTokens, finalOutputTokens = outputTokens
        const split = finalInputTokens != null && finalOutputTokens != null
        const consumed = split ? finalInputTokens + finalOutputTokens : estimateTokens(prompt, undefined, full)
        await recordUsage(req.db, AI_TOKENS, period, `ai:${id}`, consumed)
        if (split) {
          await recordAiSplitUsage(req.db, period, id, { inputTokens: finalInputTokens, outputTokens: finalOutputTokens }).catch((err) => {
            req.log.error({ err, id }, 'ai-transform: split-usage detail write failed (ai.tokens itself still recorded)')
          })
        }
        if (!byok) {
          for (const threshold of crossedThresholds(usedBefore, usedBefore + consumed, allowance, USAGE_ALERT_THRESHOLDS)) {
            if (await recordThresholdAlert(req.db, AI_TOKENS, period, threshold)) {
              emit({ type: 'usage.threshold_crossed', tenantId: req.tenant.id, resource: AI_TOKENS, threshold, period })
            }
          }
        }
      }

      if (!reply.raw.destroyed) sseSend(reply, { done: true, failed })
      reply.raw.end()
    })
  })
}

// Same defaults as ai.ts, but a separate budget.
const AI_RATE_LIMIT_PER_TENANT = readIntEnv('AI_RATE_LIMIT_PER_TENANT', process.env.AI_RATE_LIMIT_PER_TENANT, 60, { min: 0 })
const AI_RATE_LIMIT_WINDOW_S = readIntEnv('AI_RATE_LIMIT_WINDOW_S', process.env.AI_RATE_LIMIT_WINDOW_S, 60, { min: 0 })
const USAGE_ALERT_THRESHOLDS = [0.8, 1.0]
