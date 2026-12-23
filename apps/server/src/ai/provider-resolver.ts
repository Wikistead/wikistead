// Resolves a tenant's BYOK AI provider config.
//
//   hasAiProviderConfig: a cheap existence check (no decryption) for GET /ai/capability, which every
//   member calls on page load. Applies the same conditions as getAIProviderForTenant.
//
//   getAIProviderForTenant: decrypts the key and builds a client. Called only when a request needs
//   one, so the plaintext key lives for one request.
//
// A decrypt failure is treated as "not configured", as auth/sso-stance.ts does for OIDC secrets.
import { decryptSecret } from '../auth/secret-crypto.js'
import { getAIProviderFactory, type AIProvider, type AIProviderConfig } from '@wikistead/hooks'
import type { TenantDb } from '../db/index.js'
import { AI_CUSTOM_ENDPOINT_ALLOWED } from './custom-endpoint-flag.js'

export interface ResolvedAIProvider {
  readonly provider: AIProvider
  // Set here from whose credentials pay, not by the factory. It is required so that adding a managed-credit
  // path means widening this union explicitly.
  readonly source: 'byok'
}

// A row with an empty `model` counts as not configured, even though the admin route refuses to save
// one, so GET /ai/capability never reports an unusable config. `openai-compatible` also needs a
// `base_url` and the operator's custom-endpoint flag. Turning the flag off disables saved rows.
function isUsable(row: { model: string | null; provider: string; base_url: string | null }): boolean {
  if (row.model == null || row.model.trim() === '') return false
  if (row.provider === 'openai-compatible') {
    if (row.base_url == null || row.base_url.trim() === '') return false
    if (!AI_CUSTOM_ENDPOINT_ALLOWED) return false
  }
  return true
}

// Selects the same columns as getAIProviderForTenant, because isUsable needs `provider` and `base_url`.
export async function hasAiProviderConfig(db: TenantDb): Promise<boolean> {
  if (!getAIProviderFactory()) return false // no factory registered
  const [row] = await db.sql<{ model: string | null; provider: string; base_url: string | null }[]>`
    SELECT model, provider, base_url FROM ai_provider_configs LIMIT 1`
  return row != null && isUsable(row)
}

export async function getAIProviderForTenant(db: TenantDb): Promise<ResolvedAIProvider | null> {
  const factory = getAIProviderFactory()
  if (!factory) return null
  const [row] = await db.sql<{ provider: string; api_key_enc: string; model: string | null; base_url: string | null }[]>`
    SELECT provider, api_key_enc, model, base_url FROM ai_provider_configs LIMIT 1`
  if (!row) return null // deployment configured, but this tenant hasn't set up BYOK
  if (!isUsable(row)) return null // unusable row, treated as absent
  let apiKey: string
  try {
    apiKey = decryptSecret(row.api_key_enc)
  } catch {
    // Treated as absent without logging, like sso-stance.ts's handling of undecryptable rows.
    return null
  }
  const provider = factory({
    provider: row.provider as AIProviderConfig['provider'],
    apiKey,
    model: row.model ?? undefined,
    baseUrl: row.base_url ?? undefined,
  })
  return { provider, source: 'byok' }
}
