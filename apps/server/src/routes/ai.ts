import type { FastifyInstance } from 'fastify'
import { randomUUID } from 'node:crypto'
import { resolveEntitlements, decideAllowance, crossedThresholds } from '@wikistead/entitlements'
import { emit } from '@wikistead/events'
import { fgaClient, requireTenantAdmin } from '@wikistead/authz'
import type { TenantDb } from '../db/index.js'
import { bumpRateBucket } from '../rate-limit.js'
import { gatherAuthorizedContext } from '../ai/context.js'
import { hasAiProviderConfig, getAIProviderForTenant } from '../ai/provider-resolver.js'
import { getUsage, currentPeriodStart, estimateTokens, recordThresholdAlert, recordUsage } from '../usage.js'
import { AI_TOKENS, recordAiSplitUsage } from '../usage-ai.js'
import { AI_CUSTOM_ENDPOINT_ALLOWED } from '../ai/custom-endpoint-flag.js'
import { problem, problemFromLegacy, tooManyRequests } from '../problem.js'
import { readIntEnv } from '../env-number.js'

// Alert at 80% of the allowance and again at 100%.
const USAGE_ALERT_THRESHOLDS = [0.8, 1.0]

// Coarse per-tenant request limit so cost is never unbounded. Separate from the metered allowance below.
const AI_RATE_LIMIT_PER_TENANT = readIntEnv('AI_RATE_LIMIT_PER_TENANT', process.env.AI_RATE_LIMIT_PER_TENANT, 60, { min: 0 })
const AI_RATE_LIMIT_WINDOW_S = readIntEnv('AI_RATE_LIMIT_WINDOW_S', process.env.AI_RATE_LIMIT_WINDOW_S, 60, { min: 0 })

// Nothing is sent to an AI provider unless the plan includes AI, the tenant has configured its own
// provider key, and an admin has enabled AI (off by default). `ai_enabled` is read from the database,
// not the tenant cache, so turning it off takes effect immediately.

// Defaults to false when no settings row exists.
export async function getTenantAiEnabled(db: TenantDb): Promise<boolean> {
  const [row] = await db.sql<{ ai_enabled: boolean }[]>`SELECT ai_enabled FROM tenant_settings LIMIT 1`
  return row?.ai_enabled === true
}

export async function setTenantAiEnabled(db: TenantDb, tenantId: string, enabled: boolean): Promise<void> {
  await db.sql`
    INSERT INTO tenant_settings (tenant_id, ai_enabled)
    VALUES (${tenantId}, ${enabled})
    ON CONFLICT (tenant_id) DO UPDATE SET ai_enabled = ${enabled}, updated_at = now()
  `
}

export async function aiPlugin(app: FastifyInstance) {
  // Lets the UI show or hide AI features. The AI routes check the same conditions themselves.
  app.get('/ai/capability', async (req) => {
    const entitled = resolveEntitlements(req.tenant.plan).aiFeatures
    // Existence check only, no decryption: this route is not rate limited and runs on every page load.
    const configured = await hasAiProviderConfig(req.db)
    const tenantEnabled = await getTenantAiEnabled(req.db)
    // A deployment-wide boolean that is not secret. The admin console uses it to disable the
    // `openai-compatible` option with an explanation instead of failing on save.
    return {
      available: entitled && configured && tenantEnabled,
      entitled,
      configured,
      tenantEnabled,
      customEndpointAllowed: AI_CUSTOM_ENDPOINT_ALLOWED,
    }
  })

  // Admin: read the tenant AI opt-in.
  app.get('/admin/ai-settings', async (req, reply) => {
    try {
      await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    } catch {
      return problem(reply, 403, 'admin_required', 'admin only')
    }
    return { aiEnabled: await getTenantAiEnabled(req.db) }
  })

  // Admin: toggle the tenant AI opt-in.
  app.put<{ Body: { enabled?: boolean } }>('/admin/ai-settings', async (req, reply) => {
    try {
      await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    } catch {
      return problem(reply, 403, 'admin_required', 'admin only')
    }
    if (typeof req.body?.enabled !== 'boolean') return problemFromLegacy(reply, 400, 'enabled (boolean) required')
    await setTenantAiEnabled(req.db, req.tenant.id, req.body.enabled)
    emit({ type: 'tenant.ai_toggled', tenantId: req.tenant.id, actorId: req.user.sub, enabled: req.body.enabled })
    return { aiEnabled: req.body.enabled }
  })

  // Answers a question using only pages the member can view. Not a guest route, so req.user is a member.
  app.post<{ Body: { question?: string } }>('/ai/ask', async (req, reply) => {
    if (!req.user) return problem(reply, 403, 'members_only', 'forbidden') // defensive: never a guest
    if (!resolveEntitlements(req.tenant.plan).aiFeatures) return problem(reply, 403, 'ai_not_entitled', 'ai not available')
    // Decrypts the key. `source` is always 'byok' today, and any other source is capped by default.
    const resolved = await getAIProviderForTenant(req.db)
    if (!resolved) return problem(reply, 503, 'ai_not_configured', 'ai not configured')
    const provider = resolved.provider
    if (!(await getTenantAiEnabled(req.db))) return problem(reply, 403, 'ai_disabled', 'ai not enabled for this tenant')

    const question = req.body?.question?.trim()
    if (!question) return problemFromLegacy(reply, 400, 'question required')

    // Applies to BYOK too: it bounds request volume, and each call still costs server-side work.
    const ok = await bumpRateBucket(app.valkey, `ai-rl:tenant:${req.tenant.id}`, AI_RATE_LIMIT_PER_TENANT, AI_RATE_LIMIT_WINDOW_S)
    if (!ok) {
      return tooManyRequests(reply, { code: 'ai_rate_limited', retryAfterS: AI_RATE_LIMIT_WINDOW_S, detail: 'ai rate limit exceeded' })
    }

    // Refuse once the period's usage reaches the plan allowance. BYOK calls are never capped since the
    // tenant pays the provider directly, but usage is still recorded for GET /billing/usage.
    const period = currentPeriodStart()
    const allowance = resolveEntitlements(req.tenant.plan).aiTokenAllowance
    const usedBefore = await getUsage(req.db, AI_TOKENS, period)
    const byok = resolved.source === 'byok'
    if (!byok && !decideAllowance(usedBefore, allowance).allowed) {
      return problem(reply, 402, 'ai_allowance_reached', 'ai usage allowance reached for this period')
    }

    // Only pages this member can view contribute context.
    const { context, sources } = await gatherAuthorizedContext(
      { db: req.db, searchDriver: app.searchDriver, fga: fgaClient },
      { tenantId: req.tenant.id, userSub: req.user.sub, groups: req.user.groups, question },
    )
    const { text, tokens, inputTokens, outputTokens } = await provider.complete({ prompt: question, context })
    const id = randomUUID()
    // Prefer the provider's input+output split, then its combined count, then an estimate. `ai.tokens`
    // is always written because the allowance check and /billing/usage read it. The per-request
    // source id keeps recordUsage idempotent.
    const split = inputTokens != null && outputTokens != null
    const consumed = split ? inputTokens + outputTokens : (tokens ?? estimateTokens(question, context, text))
    await recordUsage(req.db, AI_TOKENS, period, `ai:${id}`, consumed)
    if (split) {
      // Detail only: a failure here must not turn an answered request into a 500.
      await recordAiSplitUsage(req.db, period, id, { inputTokens, outputTokens }).catch((err) => {
        req.log.error({ err, id }, 'ai: split-usage detail write failed (ai.tokens itself still recorded)')
      })
    }
    // recordThresholdAlert claims each threshold once per period, so concurrent requests emit once.
    // Skipped for BYOK, which has no limit to approach.
    if (!byok) {
      for (const threshold of crossedThresholds(usedBefore, usedBefore + consumed, allowance, USAGE_ALERT_THRESHOLDS)) {
        if (await recordThresholdAlert(req.db, AI_TOKENS, period, threshold)) {
          emit({ type: 'usage.threshold_crossed', tenantId: req.tenant.id, resource: AI_TOKENS, threshold, period })
        }
      }
    }
    return { answer: text, sources }
  })
}
