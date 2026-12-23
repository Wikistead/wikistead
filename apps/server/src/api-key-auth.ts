// API key verification, the third principal after member (OIDC) and guest.
//
// Invariants: every lookup requires `revoked_at IS NULL` (soft-deleted keys never authenticate), the
// hash comparison is constant-time, and the last-used update never blocks the request.
import { createHash, timingSafeEqual } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import type IORedis from 'ioredis'
import { isNarrowedKey, getNarrowedKeyGate } from '@wikistead/hooks'
import { setAuthzRestriction, setAuthzApiKey } from '@wikistead/authz'
import { resolveEntitlements } from '@wikistead/entitlements'
import { emit } from '@wikistead/events'
import { withTenantTx } from './db/index.js'
import { bumpRateBucket, API_RATE_LIMIT_WINDOW_S } from './rate-limit.js'

interface ApiKeyRow { id: string; owner_user_id: string; key_hash: string; scope: string | null; expires_at: Date | null; capabilities: string[] | null; space_ids: string[] | null; permission_model: number | null; permissions: Record<string, string> | string | null; deactivated_at: Date | null }

// `deactivated` means the key is valid but its owner is frozen (reversible by upgrading), so callers
// report that instead of "invalid key".
export type ApiKeyPrincipal = {
  sub: string; scope: 'read' | 'write'; keyId: string; deactivated: false
  // Undefined means never narrowed, and empty means narrowed to nothing. Keep them distinct.
  capabilities?: readonly string[]
  // Spaces the key is confined to (optional; set only when a module manages it),
  // with the same undefined/empty distinction. `isNarrowedKey` reads it, so a space-confined key must
  // always carry it.
  spaces?: ReadonlySet<string>
  // Permission rule version and resource-type matrix. They must be selected and set here: a column the
  // gate knows but this query does not read would fail open.
  permissionModel: 1 | 2
  permissions?: Readonly<Record<string, string>>
}
export type ApiKeyDeactivated = { deactivated: true }
// An expired key gets the same 401 as an unknown one, so its existence is not revealed. Only the log
// line differs. `deactivated: false` keeps `result?.deactivated` checks working.
export type ApiKeyExpired = { expired: true; deactivated: false }
export type ApiKeyResult = ApiKeyPrincipal | ApiKeyDeactivated | ApiKeyExpired

/** `jsonb` arrives as text from this driver. An unparseable value confines to nothing. */
function parsePermissions(raw: Record<string, string> | string): Readonly<Record<string, string>> {
  if (typeof raw !== 'string') return raw
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {}
  } catch { return {} }
}

// Returns the owner and scope, or null if the key is invalid or revoked. Called only for `wks_` tokens,
// with no OIDC fallback. Format: wks_{8-char prefix}_{32-char secret}. A NULL scope means 'write'.
export async function verifyApiKey(
  token: string,
  tenantId: string,
): Promise<ApiKeyResult | null> {
  if (!token.startsWith('wks_')) return null

  // 'wks_' plus 8 base64url chars. base64url includes '_', so slice by length instead of searching.
  const keyPrefix = token.slice(0, 12)
  if (token.length < 13 || token[12] !== '_') return null

  // RLS provides tenant isolation. Deactivation is read through a LEFT JOIN and checked below, so it
  // is not confused with an unknown key.
  const row = await (withTenantTx(tenantId, async (tx) => {
    const [r] = await tx<ApiKeyRow[]>`
      SELECT k.id, k.owner_user_id, k.key_hash, k.scope, k.expires_at, k.capabilities, k.space_ids,
             k.permission_model, k.permissions, m.deactivated_at
      FROM api_keys k
      LEFT JOIN members m ON m.sub = k.owner_user_id
      WHERE k.key_prefix    = ${keyPrefix}
        AND k.revoked_at IS NULL
    `
    return r ?? null
  }) as Promise<ApiKeyRow | null>)

  if (!row) return null

  // Constant-time comparison.
  const incoming = createHash('sha256').update(token).digest()
  const stored   = Buffer.from(row.key_hash, 'hex')
  if (incoming.length !== stored.length || !timingSafeEqual(incoming, stored)) return null

  // Checked after the hash comparison so only the secret holder learns that a key expired.
  if (row.expires_at && row.expires_at.getTime() <= Date.now()) return { expired: true, deactivated: false }

  // Also after the comparison, for the same reason. A member frozen by a seat-cap downgrade keeps their
  // FGA membership, so this check (and the login path's) is what refuses them. The key is left intact.
  if (row.deactivated_at) return { deactivated: true }

  // Fire-and-forget. api_keys is FORCE RLS, so the update needs the tenant context.
  void withTenantTx(tenantId, (tx) => tx`UPDATE api_keys SET last_used_at = now() WHERE id = ${row.id}`).catch(() => {})

  // keyId enables per-key rate limiting without another query.
  return {
    sub: row.owner_user_id, scope: row.scope === 'read' ? 'read' : 'write', keyId: row.id, deactivated: false,
    // Anything other than 2 is a v1 key.
    permissionModel: row.permission_model === 2 ? 2 : 1,
    ...(row.capabilities ? { capabilities: row.capabilities } : {}),
    ...(row.space_ids ? { spaces: new Set(row.space_ids) } : {}),
    // Parsed here because the driver returns `jsonb` as text.
    ...(row.permissions ? { permissions: parsePermissions(row.permissions) } : {}),
  }
}

// The /mcp counterpart of the API-key branch in `app.ts`'s `onRequest` hook. It skips the scope ceiling
// (the caller maps `scope` onto per-tool scopes) and the membership and `mcp_enabled` checks, which the
// caller runs. Not pure: it sets the authz scope, touches Valkey and emits events.
export type McpApiKeyAuthFailure =
  | { status: 401; reason: 'invalid or revoked' | 'expired' | 'narrowed key with no gate registered' | 'narrowed key outside its capabilities' | 'owner deactivated' | 'api access not entitled' }
  | { status: 429; reason: 'rate limited'; retryAfterS: number }

export type McpApiKeyAuthResult =
  | { ok: true; sub: string; scope: 'read' | 'write'; keyId: string }
  | { ok: false; failure: McpApiKeyAuthFailure }

/**
 * Verify a `wks_` key for an MCP request and run the gates every other route applies to it. Returns a
 * typed result instead of writing a response, because `/mcp` renders its own uniform 401.
 */
export async function authenticateMcpApiKey(
  token: string,
  req: FastifyRequest,
  valkey: IORedis,
): Promise<McpApiKeyAuthResult> {
  const tenantId = req.tenant.id
  const apiUser = await verifyApiKey(token, tenantId)
  if (!apiUser) {
    emit({ type: 'auth.failed', tenantId, method: 'apikey', reason: 'invalid or revoked' })
    return { ok: false, failure: { status: 401, reason: 'invalid or revoked' } }
  }
  if ('expired' in apiUser) {
    emit({ type: 'auth.failed', tenantId, method: 'apikey', reason: 'expired' })
    return { ok: false, failure: { status: 401, reason: 'expired' } }
  }
  if (apiUser.deactivated) {
    // Unlike app.ts, no distinct `member_deactivated` answer: /mcp returns one uniform 401.
    emit({ type: 'auth.failed', tenantId, method: 'apikey', reason: 'owner deactivated' })
    return { ok: false, failure: { status: 401, reason: 'owner deactivated' } }
  }
  // Space confinement, memoised per request as in app.ts.
  if (apiUser.spaces) {
    const spaceOf = new Map<string, Promise<string | null>>()
    setAuthzRestriction({ spaces: apiUser.spaces }, (pageId: string) => {
      let hit = spaceOf.get(pageId)
      if (!hit) {
        hit = req.db.sql<{ space_id: string }[]>`SELECT space_id FROM pages WHERE id = ${pageId}`
          .then((rows) => rows[0]?.space_id ?? null)
        spaceOf.set(pageId, hit)
      }
      return hit
    })
  }
  // Neither narrowing table lists this route, so every narrowed key is refused, with or without a
  // registered gate. MCP issues no credentials, so `CREDENTIAL_MINTING_ROUTES` does not apply.
  if (isNarrowedKey(apiUser)) {
    const gate = getNarrowedKeyGate()
    if (!gate || !gate({
      capabilities: apiUser.capabilities, method: req.method, routePattern: req.routeOptions?.url,
      spaces: apiUser.spaces ?? null,
      permissionModel: apiUser.permissionModel, permissions: apiUser.permissions ?? null,
    })) {
      emit({ type: 'auth.failed', tenantId, method: 'apikey', reason: gate ? 'narrowed key outside its capabilities' : 'narrowed key with no gate registered' })
      return { ok: false, failure: { status: 401, reason: gate ? 'narrowed key outside its capabilities' : 'narrowed key with no gate registered' } }
    }
  }
  // The `apiAccess` plan gate, separate from the `mcpWrite` entitlement on write tools.
  const ent = resolveEntitlements(req.tenant.plan)
  if (!ent.apiAccess) {
    emit({ type: 'auth.failed', tenantId, method: 'apikey', reason: 'api access not entitled' })
    return { ok: false, failure: { status: 401, reason: 'api access not entitled' } }
  }
  // Per-key and per-tenant rate limits, counted once per POST (no JSON-RPC batching).
  const rl = ent.apiRateLimit
  if (rl.perKey !== Infinity || rl.perTenant !== Infinity) {
    const okKey = await bumpRateBucket(valkey, `apikey-rl:key:${apiUser.keyId}`, rl.perKey, API_RATE_LIMIT_WINDOW_S)
    const okTenant = await bumpRateBucket(valkey, `apikey-rl:tenant:${tenantId}`, rl.perTenant, API_RATE_LIMIT_WINDOW_S)
    if (!okKey || !okTenant) {
      emit({ type: 'auth.failed', tenantId, method: 'apikey', reason: 'rate limited' })
      return { ok: false, failure: { status: 429, reason: 'rate limited', retryAfterS: API_RATE_LIMIT_WINDOW_S } }
    }
  }
  // The audit ledger records the key, not only the sub.
  setAuthzApiKey(apiUser.keyId)
  emit({ type: 'auth.success', tenantId, actorId: apiUser.sub, method: 'apikey' })
  return { ok: true, sub: apiUser.sub, scope: apiUser.scope, keyId: apiUser.keyId }
}
