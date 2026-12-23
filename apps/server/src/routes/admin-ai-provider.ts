import { readLegacyInput } from '../api-case.js'
import type { FastifyInstance } from 'fastify'
import { requireTenantAdmin } from '@wikistead/authz'
import { emit } from '@wikistead/events'
import { encryptSecret } from '../auth/secret-crypto.js'
import { AI_CUSTOM_ENDPOINT_ALLOWED } from '../ai/custom-endpoint-flag.js'
import { problem } from '../problem.js'

// Admin settings for the workspace's own (BYOK) AI provider, read by `getAIProviderForTenant`.
// `openai-compatible` takes an admin-supplied base URL. It must be enabled by the operator and its
// requests go through the SSRF guard in safe-fetch.ts.
const MAX_API_KEY_BYTES = 4096
const MAX_MODEL_BYTES = 200
const VALID_PROVIDERS = ['anthropic', 'openai', 'gemini', 'openai-compatible'] as const
type ValidProvider = typeof VALID_PROVIDERS[number]
function isValidProvider(p: string | undefined): p is ValidProvider {
  return VALID_PROVIDERS.includes(p as ValidProvider)
}
// Control, newline and bidi-override characters are rejected: `model` is shown in admin UI and logs.
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/

// `model` is required: the adapters have no default model, so a config without one would report
// `configured: true` and then fail on first use. Each error has a stable `code` the UI can localize.
function validModel(model: unknown): { ok: true; model: string } | { ok: false; code: 'model_required' | 'model_invalid'; reason: string } {
  if (typeof model !== 'string') return { ok: false, code: 'model_required', reason: 'model is required' }
  const trimmed = model.trim()
  if (trimmed === '') return { ok: false, code: 'model_required', reason: 'model is required' }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_MODEL_BYTES) return { ok: false, code: 'model_invalid', reason: `model must be at most ${MAX_MODEL_BYTES} bytes` }
  if (CONTROL_CHAR_RE.test(trimmed)) return { ok: false, code: 'model_invalid', reason: 'model must not contain control characters' }
  return { ok: true, model: trimmed }
}

export async function adminAiProviderPlugin(app: FastifyInstance) {
  // Never returns the key.
  app.get('/admin/ai-provider', async (req, reply) => {
    try {
      await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    } catch {
      return problem(reply, 403, 'admin_required', 'admin only')
    }
    const [row] = await req.db.sql<{ provider: string; model: string | null; base_url: string | null }[]>`
      SELECT provider, model, base_url FROM ai_provider_configs LIMIT 1`
    if (!row) return null
    // base_url is only set for openai-compatible.
    return row.base_url != null ? { provider: row.provider, model: row.model, baseUrl: row.base_url } : { provider: row.provider, model: row.model }
  })

  // `apiKey` may be omitted to keep the stored key (same as admin-connections.ts). `null` is rejected,
  // so use DELETE instead. `model` is required on every PUT so an update cannot erase it.
  app.put<{ Body: { provider?: string; apiKey?: string | null; model?: string; baseUrl?: string } }>('/admin/ai-provider', async (req, reply) => {
    try {
      await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    } catch {
      return problem(reply, 403, 'admin_required', 'admin only')
    }
    const provider = req.body?.provider
    if (!isValidProvider(provider)) {
      return problem(reply, 400, 'invalid_provider', `provider must be one of: ${VALID_PROVIDERS.join(', ')}`)
    }
    // Custom endpoints are unreachable unless the operator enabled them.
    if (provider === 'openai-compatible' && !AI_CUSTOM_ENDPOINT_ALLOWED) {
      return problem(reply, 400, 'custom_endpoint_disabled', 'openai-compatible requires AI_ALLOW_CUSTOM_ENDPOINT to be set by the operator')
    }
    // The legacy `base_url` spelling is still accepted, with Deprecation/Sunset headers.
    const suppliedBaseUrl = readLegacyInput<unknown>(req.body as Record<string, unknown> | undefined, 'baseUrl', 'base_url', reply)
    let baseUrl: string | null = null
    if (provider === 'openai-compatible') {
      const raw = suppliedBaseUrl
      if (typeof raw !== 'string' || raw.trim() === '') {
        return problem(reply, 400, 'base_url_required', 'baseUrl is required for openai-compatible')
      }
      let parsed: URL
      try { parsed = new URL(raw) } catch { return problem(reply, 400, 'base_url_invalid', 'baseUrl is not a valid URL') }
      // Input validation only. SSRF protection happens at request time in safe-fetch.ts.
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return problem(reply, 400, 'base_url_invalid', 'baseUrl must be http or https')
      }
      baseUrl = raw.trim()
    } else if (suppliedBaseUrl != null) {
      return problem(reply, 400, 'base_url_not_allowed', 'baseUrl must not be set for this provider')
    }
    if (req.body?.apiKey === null) {
      return problem(reply, 400, 'api_key_null', 'apiKey cannot be cleared with null — use DELETE /admin/ai-provider to remove the configuration')
    }
    const modelRes = validModel(req.body?.model)
    if (!modelRes.ok) return problem(reply, 400, modelRes.code, modelRes.reason)

    if (req.body?.apiKey != null && typeof req.body.apiKey !== 'string') {
      return problem(reply, 400, 'api_key_invalid', 'apiKey must be a string')
    }
    const [existing] = await req.db.sql<{ api_key_enc: string; provider: string; base_url: string | null }[]>`
      SELECT api_key_enc, provider, base_url FROM ai_provider_configs LIMIT 1`
    // A stored key never carries over to a new provider or base_url, or omitting apiKey could send the
    // existing key to an attacker-chosen host.
    const destinationChanged = !existing || existing.provider !== provider || (existing.base_url ?? null) !== baseUrl
    if (destinationChanged && !req.body?.apiKey) {
      return problem(reply, 400, 'api_key_required', 'apiKey is required when changing provider or baseUrl — a stored key never carries over to a new destination')
    }
    let apiKeyEnc: string
    if (req.body?.apiKey) {
      if (Buffer.byteLength(req.body.apiKey, 'utf8') > MAX_API_KEY_BYTES) {
        return problem(reply, 400, 'api_key_too_long', `apiKey must be at most ${MAX_API_KEY_BYTES} bytes`)
      }
      apiKeyEnc = encryptSecret(req.body.apiKey)
    } else if (existing) {
      apiKeyEnc = existing.api_key_enc
    } else {
      return problem(reply, 400, 'api_key_required', 'apiKey is required (no existing configuration to keep it from)')
    }

    await req.db.sql`
      INSERT INTO ai_provider_configs (tenant_id, provider, api_key_enc, model, base_url, updated_at)
      VALUES (${req.tenant.id}, ${provider}, ${apiKeyEnc}, ${modelRes.model}, ${baseUrl}, now())
      ON CONFLICT (tenant_id) DO UPDATE SET
        provider = ${provider}, api_key_enc = ${apiKeyEnc}, model = ${modelRes.model}, base_url = ${baseUrl}, updated_at = now()
    `
    emit({ type: 'tenant.ai_provider_configured', tenantId: req.tenant.id, actorId: req.user.sub, provider, model: modelRes.model })
    return baseUrl != null ? { provider, model: modelRes.model, baseUrl } : { provider, model: modelRes.model }
  })

  app.delete('/admin/ai-provider', async (req, reply) => {
    try {
      await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    } catch {
      return problem(reply, 403, 'admin_required', 'admin only')
    }
    await req.db.sql`DELETE FROM ai_provider_configs WHERE tenant_id = ${req.tenant.id}`
    return reply.code(204).send()
  })
}
