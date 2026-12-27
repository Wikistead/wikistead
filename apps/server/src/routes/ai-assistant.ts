import type { FastifyInstance, FastifyReply } from 'fastify'
import { randomUUID } from 'node:crypto'
import { check } from '@wikistead/authz'
import { resolveEntitlements, decideAllowance, crossedThresholds } from '@wikistead/entitlements'
import { emit } from '@wikistead/events'
import type { AIConversationTurn } from '@wikistead/hooks'
import { docName } from '@wikistead/types'
import { bumpRateBucket } from '../rate-limit.js'
import { hijackWithRelease } from '../hijack-release.js'
import { hasAiProviderConfig, getAIProviderForTenant } from '../ai/provider-resolver.js'
import { getUsage, currentPeriodStart, estimateTokens, recordThresholdAlert, recordUsage } from '../usage.js'
import { AI_TOKENS, recordAiSplitUsage } from '../usage-ai.js'
import { getTenantAiEnabled } from './ai.js'
import { assistantToolDefs, makeConfirmGatedExecuteTool, DEFAULT_MAX_TURNS, DEFAULT_DEADLINE_MS, DEFAULT_CONFIRM_TIMEOUT_MS, type ToolCallIdCell } from '../ai/tool-loop.js'
import { resolveConfirmation } from '../ai/confirmation-gate.js'
import { mcpEditDraft, CollabUnavailableError } from '../collab-mcpedit.js'
import { MAX_EDIT_BODY_CHARS } from '../ai/assistant-tools.js'
import { problem, problemFromLegacy, tooManyRequests } from '../problem.js'
import { readIntEnv } from '../env-number.js'

// The assistant panel: a multi-turn tool-calling loop (unlike /ai/transform and /ai/ask, which get no
// tools). The open page, space and selection are passed as system context, never as tool arguments,
// so the tool schemas stay identical to the MCP server's.

const MAX_PROMPT_CHARS = 20_000
const MAX_SELECTION_CHARS = 20_000
const MAX_HISTORY_TURNS = 40
const MAX_HISTORY_TURN_CHARS = 20_000
const USAGE_ALERT_THRESHOLDS = [0.8, 1.0]

const AI_RATE_LIMIT_PER_TENANT = readIntEnv('AI_RATE_LIMIT_PER_TENANT', process.env.AI_RATE_LIMIT_PER_TENANT, 60, { min: 0 })
const AI_RATE_LIMIT_WINDOW_S = readIntEnv('AI_RATE_LIMIT_WINDOW_S', process.env.AI_RATE_LIMIT_WINDOW_S, 60, { min: 0 })

// The loop deadline is fixed at start, and a confirm prompt can wait up to DEFAULT_CONFIRM_TIMEOUT_MS,
// which alone exceeds the default deadline. This route is the only one that pauses, so it adds the
// confirm wait on top of the (env-configurable) default instead of raising the default for everyone.
export const ASSISTANT_DEADLINE_MS = DEFAULT_CONFIRM_TIMEOUT_MS + DEFAULT_DEADLINE_MS

interface AssistantStreamBody {
  prompt?: string
  history?: Array<{ role?: string; text?: string }>
  openPage?: { id?: string; title?: string }
  spaceId?: string
  selection?: string
}

function sseSend(reply: FastifyReply, event: unknown) {
  reply.raw.write(`data: ${JSON.stringify(event)}\n\n`)
}

// Builds the system context from what the client says is open. Absent fields are omitted, because
// the model might repeat a "none" back.
function buildAmbientContext(body: AssistantStreamBody): string | undefined {
  const lines: string[] = []
  if (body.openPage?.id && typeof body.openPage.title === 'string') {
    lines.push(`The user currently has the page "${body.openPage.title}" (id: ${body.openPage.id}) open.`)
  }
  if (typeof body.spaceId === 'string' && body.spaceId) {
    lines.push(`Their current space id is ${body.spaceId}.`)
  }
  if (typeof body.selection === 'string' && body.selection.trim()) {
    lines.push(`They have this text selected:\n${body.selection.slice(0, MAX_SELECTION_CHARS)}`)
  }
  return lines.length ? lines.join('\n') : undefined
}

function parseHistory(raw: AssistantStreamBody['history']): AIConversationTurn[] {
  if (!Array.isArray(raw)) return []
  const turns: AIConversationTurn[] = []
  for (const h of raw.slice(-MAX_HISTORY_TURNS)) {
    if ((h?.role !== 'user' && h?.role !== 'assistant') || typeof h?.text !== 'string' || !h.text.trim()) continue
    turns.push({ role: h.role, text: h.text.slice(0, MAX_HISTORY_TURN_CHARS) })
  }
  return turns
}

export async function aiAssistantPlugin(app: FastifyInstance) {
  app.post<{ Body: AssistantStreamBody }>('/ai/assistant/stream', async (req, reply) => {
    if (!req.user) return problem(reply, 403, 'members_only', 'forbidden') // defensive: never a guest
    // Same three gates and error codes as ai.ts and ai-transform.ts, so clients can tell them apart.
    if (!resolveEntitlements(req.tenant.plan).aiFeatures) return problem(reply, 403, 'ai_not_entitled', 'ai not available')
    if (!(await hasAiProviderConfig(req.db))) return problem(reply, 503, 'ai_not_configured', 'ai not configured')
    if (!(await getTenantAiEnabled(req.db))) return problem(reply, 403, 'ai_disabled', 'ai not enabled for this tenant')

    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : ''
    if (!prompt) return problemFromLegacy(reply, 400, 'prompt is required')
    if (prompt.length > MAX_PROMPT_CHARS) return problemFromLegacy(reply, 400, 'prompt is too large')

    // Separate bucket from /ai/ask and /ai/transform so the surfaces do not starve each other.
    const ok = await bumpRateBucket(app.valkey, `ai-assistant-rl:tenant:${req.tenant.id}`, AI_RATE_LIMIT_PER_TENANT, AI_RATE_LIMIT_WINDOW_S)
    if (!ok) {
      return tooManyRequests(reply, { code: 'ai_rate_limited', retryAfterS: AI_RATE_LIMIT_WINDOW_S, detail: 'ai rate limit exceeded' })
    }

    const resolved = await getAIProviderForTenant(req.db)
    if (!resolved) return problem(reply, 503, 'ai_not_configured', 'ai not configured')
    const provider = resolved.provider
    if (!provider.runWithTools) return problemFromLegacy(reply, 500, 'ai provider does not support tool use')
    // Local const: the narrowing does not carry into the closure below.
    const runWithTools = provider.runWithTools

    const period = currentPeriodStart()
    const allowance = resolveEntitlements(req.tenant.plan).aiTokenAllowance
    const usedBefore = await getUsage(req.db, AI_TOKENS, period)
    const byok = resolved.source === 'byok'
    if (!byok && !decideAllowance(usedBefore, allowance).allowed) {
      return problem(reply, 402, 'ai_allowance_reached', 'ai usage allowance reached for this period')
    }

    const context = buildAmbientContext(req.body ?? {})
    const history = parseHistory(req.body?.history)
    const invocationId = randomUUID()
    // Tracks which pending tool call a confirm POST answers (see confirmation-gate.ts).
    const pendingToolCallId: ToolCallIdCell = { current: undefined }
    const executeTool = makeConfirmGatedExecuteTool(req, app, invocationId, pendingToolCallId)

    // hijackWithRelease ensures req.db.release() runs even if the stream throws.
    await hijackWithRelease(req, reply, async () => {
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      })
      // Sent first, as its own event, so the client knows which invocation a confirm POST targets.
      sseSend(reply, { invocationId })

      let full = ''
      let inputTokens: number | undefined, outputTokens: number | undefined
      let failed = false
      try {
        for await (const ev of runWithTools({
          prompt,
          ...(context ? { context } : {}),
          history,
          tools: assistantToolDefs(),
          executeTool,
          maxTurns: DEFAULT_MAX_TURNS,
          deadlineMs: ASSISTANT_DEADLINE_MS,
        })) {
          // Check `reply.raw`, never `req.raw`: the request stream is destroyed as soon as the POST body
          // has been read, long before a paused confirm prompt resumes.
          if (reply.raw.destroyed) break // client disconnected
          sseSend(reply, ev)
          // The client decides from the tool name whether to show a confirm prompt.
          if (ev.type === 'tool_call') pendingToolCallId.current = ev.id
          else if (ev.type === 'delta') full += ev.text
          else if (ev.type === 'done') { inputTokens = ev.inputTokens; outputTokens = ev.outputTokens }
        }
      } catch {
        failed = true
        sseSend(reply, { error: 'AI provider upstream error', code: 'ai_provider_upstream_error' })
      }

      // Meter even if the client disconnected: the provider call already happened. Skip only when the
      // provider threw before producing any text, since that call may never have completed upstream.
      // Same rule as ai-transform.ts.
      if (full || !failed) {
        const id = randomUUID()
        const finalInputTokens = inputTokens, finalOutputTokens = outputTokens
        const split = finalInputTokens != null && finalOutputTokens != null
        const consumed = split ? finalInputTokens + finalOutputTokens : estimateTokens(prompt, context, full)
        await recordUsage(req.db, AI_TOKENS, period, `ai:${id}`, consumed)
        if (split) {
          await recordAiSplitUsage(req.db, period, id, { inputTokens: finalInputTokens, outputTokens: finalOutputTokens }).catch((err) => {
            req.log.error({ err, id }, 'ai-assistant: split-usage detail write failed (ai.tokens itself still recorded)')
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

      if (!reply.raw.destroyed) sseSend(reply, { streamDone: true, failed })
      reply.raw.end()
    })
  })

  // Resolves a paused create_comment/publish_page tool call. `proceed: false` and a timeout both
  // decline it, and the loop sees a normal "not confirmed" result (no authz failure).
  app.post<{ Params: { invocationId: string }; Body: { toolCallId?: string; proceed?: boolean } }>('/ai/assistant/:invocationId/confirm', async (req, reply) => {
    if (!req.user) return problem(reply, 403, 'members_only', 'forbidden')
    if (typeof req.body?.proceed !== 'boolean') return problemFromLegacy(reply, 400, 'proceed (boolean) required')
    // The id from the `tool_call` event, so a stale or duplicate POST cannot confirm a later call.
    if (typeof req.body?.toolCallId !== 'string' || !req.body.toolCallId) return problemFromLegacy(reply, 400, 'toolCallId (string) required')
    const delivered = await resolveConfirmation(app.valkey, req.params.invocationId, req.tenant.id, req.user.sub, req.body.toolCallId, req.body.proceed)
    if (!delivered) return problem(reply, 404, 'not_found', 'no pending confirmation for that invocation')
    return { ok: true }
  })

  // Undo for the panel's `edit_body` result. The model cannot reach this op (`restore_draft` is not
  // in the tool schema). `content` is the `before` snapshot from edit_body's result. The trust boundary
  // is the same as edit_body, since an `edit` grant already allows writing any markdown to the draft.
  app.post<{ Body: { pageId?: string; content?: string } }>('/ai/assistant/undo/edit_body', async (req, reply) => {
    if (!req.user) return problem(reply, 403, 'members_only', 'forbidden')
    if (!resolveEntitlements(req.tenant.plan).aiFeatures) return problem(reply, 403, 'ai_not_entitled', 'ai not available')
    if (!(await hasAiProviderConfig(req.db))) return problem(reply, 503, 'ai_not_configured', 'ai not configured')
    if (!(await getTenantAiEnabled(req.db))) return problem(reply, 403, 'ai_disabled', 'ai not enabled for this tenant')

    const pageId = typeof req.body?.pageId === 'string' ? req.body.pageId : ''
    const content = typeof req.body?.content === 'string' ? req.body.content : undefined
    if (!pageId) return problemFromLegacy(reply, 400, 'pageId is required')
    if (content === undefined) return problemFromLegacy(reply, 400, 'content is required')
    if (content.length > MAX_EDIT_BODY_CHARS) return problemFromLegacy(reply, 400, 'content is too large')

    // Same OpenFGA `edit` check as edit_body, before any collab dispatch.
    const allowed = await check(app.fga, `user:${req.user.sub}`, 'edit', { type: 'page', id: pageId })
    if (!allowed) return problem(reply, 403, 'edit_required', 'cannot edit that page')

    try {
      const result = await mcpEditDraft(app.valkey, docName(req.tenant.id, pageId), {
        op: 'restore_draft', content, user: `user:${req.user.sub}`, tenant: req.tenant.id, sizeCap: MAX_EDIT_BODY_CHARS,
      })
      if (!result.ok) return problemFromLegacy(reply, 409, result.error === 'forbidden' ? 'cannot edit that page' : (result.error ?? 'undo failed'))
      return { ok: true }
    } catch (e) {
      if (e instanceof CollabUnavailableError) return problemFromLegacy(reply, 503, e.message)
      throw e
    }
  })
}
