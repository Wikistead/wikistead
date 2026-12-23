import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { OpenFgaClient } from '@openfga/sdk'
import { emit } from '@wikistead/events'
import { requireTenantAdmin, isTenantAdmin, isApiKeyIssuer, filterAuthorized } from '@wikistead/authz'
import { resolveEntitlements } from '@wikistead/entitlements'
import { entitlementDenied } from '../entitlement-ux.js'
import { auditIfEntitled } from '../audit/sink.js'
import { resolveAuthorIdentities } from '../author-identity.js'
import { enqueueWebhookOutbox } from './webhooks.js'
import type { TenantDb } from '../db/index.js'
import { problem } from '../problem.js'

export type ApiScope = 'read' | 'write'
// Who may issue keys is the `api_key_issue` relation in OpenFGA. Admins always
// pass, and a `tenant#member` userset tuple lets every member issue keys.

interface ApiKeyRow {
  id: string; tenant_id: string; owner_user_id: string; name: string
  key_prefix: string; scope: string | null; created_at: Date; last_used_at: Date | null; revoked_at: Date | null
  expires_at?: Date | null
  capabilities?: string[] | null
  space_ids?: string[] | null
  permission_model?: number | null
  permissions?: Record<string, string> | string | null
}
export interface ApiKeySummary {
  id: string; name: string; keyPrefix: string; scope: ApiScope; createdAt: Date; lastUsedAt: Date | null
  // null = never expires.
  expiresAt?: Date | null
  // Admin list only (GET /api-keys), so an admin can revoke a specific member's key. ownerName has no
  // email fallback.
  ownerUserId?: string; ownerName?: string | null
  // Present only when the key is restricted in that dimension. `spaces` names only spaces the caller
  // may view. Others are counted but not named.
  capabilities?: readonly string[]
  spaces?: { count: number; named: { id: string; name: string }[] }
  // `1`: legacy verbs mapped through the route table. `2`: per-resource-type permission matrix.
  // Always present so clients do not have to assume a default.
  permissionModel: 1 | 2
  permissions?: Readonly<Record<string, string>>
}

// The tenant's maximum key lifetime in days. null = no limit (the default).
export async function getApiKeyMaxAgeDays(db: TenantDb): Promise<number | null> {
  const [row] = await db.sql<{ api_key_max_age_days: number | null }[]>`
    SELECT api_key_max_age_days FROM tenant_settings LIMIT 1
  `
  return row?.api_key_max_age_days ?? null
}

export async function setApiKeyMaxAgeDays(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; userId: string; maxAgeDays: number | null },
): Promise<void> {
  await requireTenantAdmin(fga, args.userId, args.tenantId)
  const d = args.maxAgeDays
  if (d !== null && (!Number.isInteger(d) || d < 1 || d > 3650)) {
    throw Object.assign(new Error('max age must be between 1 and 3650 days, or null for no ceiling'), { statusCode: 400, code: 'invalid_max_age' })
  }
  await db.sql`
    INSERT INTO tenant_settings (tenant_id, api_key_max_age_days, updated_at)
    VALUES (${args.tenantId}, ${d}, now())
    ON CONFLICT (tenant_id) DO UPDATE SET api_key_max_age_days = ${d}, updated_at = now()
  `
}

// The tenant's maximum scope for new keys. A missing value means 'write' (no cap).
export async function getApiKeyMaxScope(db: TenantDb): Promise<ApiScope> {
  const [row] = await db.sql<{ api_key_max_scope: string | null }[]>`
    SELECT api_key_max_scope FROM tenant_settings LIMIT 1
  `
  return row?.api_key_max_scope === 'read' ? 'read' : 'write'
}

export async function setApiKeyMaxScope(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; userId: string; maxScope: ApiScope },
): Promise<void> {
  await requireTenantAdmin(fga, args.userId, args.tenantId)
  if (args.maxScope !== 'read' && args.maxScope !== 'write') throw Object.assign(new Error('invalid scope'), { statusCode: 400 })
  await db.sql`
    INSERT INTO tenant_settings (tenant_id, api_key_max_scope, updated_at)
    VALUES (${args.tenantId}, ${args.maxScope}, now())
    ON CONFLICT (tenant_id) DO UPDATE SET api_key_max_scope = ${args.maxScope}, updated_at = now()
  `
}
export interface ApiKeyCreated extends ApiKeySummary {
  // Returned once at creation and never stored.
  plaintext: string
}

// Create an API key. The plaintext is returned once, and only its sha256 hash is stored.
// Format: wks_{8-char prefix}_{32-char secret}. The prefix is indexed for lookup before the hash check.
//
// `scope` defaults to 'write' and may not exceed the tenant's max scope (403). Issuing requires the
// `apiAccess` entitlement and is capped by `maxApiKeys`.
export async function createApiKey(
  db: TenantDb,
  args: {
    tenantId: string; plan: string; ownerUserId: string; name: string; scope?: ApiScope; expiresInDays?: number | null
    // Restrictions. null = unrestricted in that dimension, and an empty list = restricted to nothing. Stored
    // here even when no module interprets them, so removing one never widens an existing key.
    capabilities?: readonly string[] | null
    spaces?: readonly string[] | null
    // Permission matrix, whose presence makes this a v2 key.
    permissions?: Readonly<Record<string, string>> | null
  },
): Promise<ApiKeyCreated> {
  const ent = resolveEntitlements(args.plan)
  if (!ent.apiAccess) {
    throw entitlementDenied('api', 'API keys are not available on this plan')
  }
  // With a matrix, scope is derived: any `write` cell makes a write key. A read scope is enforced by
  // HTTP method separately, so an all-read key cannot write even if the route map is wrong.
  const derived: ApiScope | undefined = args.permissions
    ? (Object.values(args.permissions).some((a) => a === 'write') ? 'write' : 'read')
    : undefined
  const scope: ApiScope = derived ?? (args.scope === 'read' ? 'read' : 'write')
  if (scope === 'write' && (await getApiKeyMaxScope(db)) === 'read') {
    throw Object.assign(new Error('this tenant allows read-only API keys only'), { statusCode: 403, code: 'scope_capped' })
  }
  // A lifetime over the tenant's limit is refused outright, so the caller is not
  // surprised later when a shortened key expires early.
  const ceiling = await getApiKeyMaxAgeDays(db)
  const days = args.expiresInDays ?? null
  if (days !== null && (!Number.isInteger(days) || days < 1)) {
    throw Object.assign(new Error('expiresInDays must be a positive whole number of days'), { statusCode: 400, code: 'invalid_expiry' })
  }
  if (ceiling !== null && (days === null || days > ceiling)) {
    throw Object.assign(new Error(`this tenant caps API key lifetime at ${ceiling} days`), { statusCode: 403, code: 'expiry_capped' })
  }
  const prefix    = randomBytes(6).toString('base64url')   // exactly 8 chars (6 bytes → base64url)
  const secret    = randomBytes(24).toString('base64url')  // exactly 32 chars (24 bytes → base64url)
  const plaintext = `wks_${prefix}_${secret}`
  const keyPrefix = `wks_${prefix}`
  const keyHash   = createHash('sha256').update(plaintext).digest('hex')

  // Per-workspace key cap. A per-tenant advisory lock makes the count and insert atomic so concurrent
  // requests cannot both take the last slot. Revoked and expired keys do not count. An unlimited cap
  // skips the lock.
  const [row] = await db.tx(async (tx) => {
    if (Number.isFinite(ent.maxApiKeys)) {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${'api-keys:' + args.tenantId})::bigint)`
      const [{ n }] = await tx<[{ n: number }]>`
        SELECT count(*)::int AS n FROM api_keys
        WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`
      if (n >= ent.maxApiKeys) {
        throw Object.assign(new Error(`this plan allows ${ent.maxApiKeys} active API key(s) per workspace; revoke one to issue another`), {
          statusCode: 403, code: 'api_key_limit', upgrade: true,
        })
      }
    }
    return tx<ApiKeyRow[]>`
      INSERT INTO api_keys (tenant_id, owner_user_id, name, key_prefix, key_hash, scope, expires_at,
                            capabilities, space_ids, permission_model, permissions)
      VALUES (${args.tenantId}, ${args.ownerUserId}, ${args.name}, ${keyPrefix}, ${keyHash}, ${scope},
              ${days === null ? null : new Date(Date.now() + days * 86_400_000)},
              ${args.capabilities ? tx.array([...args.capabilities]) : null},
              ${args.spaces ? tx.array([...args.spaces]) : null},
              ${args.permissions ? 2 : 1},
              ${args.permissions ? tx.json(args.permissions as Record<string, string>) : null})
      RETURNING id, tenant_id, owner_user_id, name, key_prefix, scope, created_at, last_used_at, revoked_at, expires_at
    `
  })
  const result: ApiKeyCreated = {
    id: row.id, name: row.name, keyPrefix: row.key_prefix, scope, createdAt: row.created_at,
    lastUsedAt: null, expiresAt: row.expires_at ?? null, plaintext,
    permissionModel: args.permissions ? 2 : 1,
    ...(args.permissions ? { permissions: args.permissions } : {}),
  }
  emit({ type: 'api_key.created', tenantId: args.tenantId, keyId: row.id, actorId: args.ownerUserId })
  return result
}

// List active API keys (RLS scopes them to the tenant). With `ownerUserId`, only that member's keys.
// Without it, every key in the tenant, which is an admin-only view.
export const API_KEYS_PAGE_LIMIT = 100

export async function listApiKeys(
  db: TenantDb,
  fga: OpenFgaClient,
  readerSub: string,
  args: { ownerUserId?: string; limit?: number } = {},
): Promise<ApiKeySummary[]> {
  const owner = args.ownerUserId
  const limit = Math.min(500, Math.max(1, args.limit ?? API_KEYS_PAGE_LIMIT))
  const rows = owner
    ? await db.sql<ApiKeyRow[]>`
        SELECT id, name, key_prefix, scope, created_at, last_used_at, owner_user_id, expires_at,
               capabilities, space_ids, permission_model, permissions
        FROM api_keys WHERE revoked_at IS NULL AND owner_user_id = ${owner}
        ORDER BY created_at DESC, id DESC LIMIT ${limit}`
    : await db.sql<ApiKeyRow[]>`
        SELECT id, name, key_prefix, scope, created_at, last_used_at, owner_user_id, expires_at,
               capabilities, space_ids, permission_model, permissions
        FROM api_keys WHERE revoked_at IS NULL
        ORDER BY created_at DESC, id DESC LIMIT ${limit}`
  // Owner names are resolved for the admin view only.
  const names = owner ? new Map<string, { displayName: string | null }>()
    : await resolveAuthorIdentities(db, rows.map((r) => r.owner_user_id))
  // Name only the spaces the caller can currently view.
  const mentioned = [...new Set(rows.flatMap((r) => r.space_ids ?? []))]
  const visible = mentioned.length
    ? await filterAuthorized(fga, `user:${readerSub}`, 'view', mentioned, undefined, 'space')
    : new Set<string>()
  const spaceNames = new Map<string, string>()
  if (visible.size) {
    const named = await db.sql<{ id: string; name: string }[]>`
      SELECT id, name FROM spaces WHERE id = ANY(${[...visible]})`
    for (const s of named) spaceNames.set(s.id, s.name)
  }

  return rows.map(r => ({
    id: r.id, name: r.name, keyPrefix: r.key_prefix,
    scope: r.scope === 'read' ? 'read' : 'write',
    createdAt: r.created_at, lastUsedAt: r.last_used_at, expiresAt: r.expires_at ?? null,
    ...(owner ? {} : { ownerUserId: r.owner_user_id, ownerName: names.get(r.owner_user_id)?.displayName ?? null }),
    // Lets the UI flag v1 keys and offer a replacement. Keys are never upgraded automatically.
    permissionModel: r.permission_model === 2 ? 2 : 1,
    ...(r.permissions ? { permissions: typeof r.permissions === 'string' ? JSON.parse(r.permissions) as Record<string, string> : r.permissions } : {}),
    ...(r.capabilities ? { capabilities: r.capabilities } : {}),
    ...(r.space_ids
      ? {
          spaces: {
            count: r.space_ids.length,
            named: r.space_ids.flatMap((id) => {
              const name = spaceNames.get(id)
              return name ? [{ id, name }] : []
            }),
          },
        }
      : {}),
  }))
}

// Revoke a key. Only the key's owner can revoke (owner_user_id = caller's user ID).
// Returns true if revoked, false if not found / already revoked / not owned by caller.
export async function revokeApiKey(
  db: TenantDb,
  args: { id: string; ownerUserId: string },
): Promise<boolean> {
  const result = await db.sql`
    UPDATE api_keys
    SET revoked_at = now()
    WHERE id              = ${args.id}
      AND owner_user_id   = ${args.ownerUserId}
      AND revoked_at IS NULL
  `
  if (result.count > 0) {
    const [row] = await db.sql<[{ tenant_id: string }]>`SELECT tenant_id FROM api_keys WHERE id = ${args.id}`
    if (row) emit({ type: 'api_key.revoked', tenantId: row.tenant_id, keyId: args.id, actorId: args.ownerUserId })
  }
  return result.count > 0
}

// Admin revoke of any member's key. RLS limits the UPDATE to the caller's tenant, so another tenant's,
// unknown or already-revoked ids all return false (the route answers 404). The audit row is written in
// the same transaction, so a failed audit rolls the revocation back.
export async function revokeApiKeyAsAdmin(
  db: TenantDb,
  tenant: { id: string; plan: string },
  args: { id: string; actorSub: string },
): Promise<boolean> {
  return db.tx(async (tx) => {
    const [row] = await tx<[{ owner_user_id: string }?]>`
      UPDATE api_keys SET revoked_at = now()
      WHERE id = ${args.id} AND revoked_at IS NULL
      RETURNING owner_user_id`
    if (!row) return false
    await auditIfEntitled(tx, tenant, { actor: `user:${args.actorSub}`, action: 'api_key.revoked', target: `api_key:${args.id}` })
    // Enqueued in the same transaction, so the webhook is delivered if and only if the revoke commits.
    // The payload carries the owner's id but not their display name, which the event does not need.
    await enqueueWebhookOutbox(tx, {
      tenantId: tenant.id,
      eventType: 'api_key.revoked',
      payload: { keyId: args.id, actorId: args.actorSub, ownerId: row.owner_user_id },
    })
    emit({ type: 'api_key.revoked', tenantId: tenant.id, keyId: args.id, actorId: args.actorSub, ownerId: row.owner_user_id })
    return true
  })
}

export async function apiKeysPlugin(app: FastifyInstance) {
  app.post<{ Body: { name: string; scope?: ApiScope; expiresInDays?: number | null } }>('/api-keys', async (req, reply) => {
    // The `code` lets the UI explain the refusal.
    if (!(await isApiKeyIssuer(app.fga, req.user.sub, req.tenant.id))) {
      throw Object.assign(new Error('api key issuance is restricted'), { statusCode: 403, code: 'api_key_issue', reason: 'api_key_issue' })
    }
    const created = await createApiKey(req.db, {
      tenantId: req.tenant.id,
      plan: req.tenant.plan,
      ownerUserId: req.user.sub,
      name: req.body.name,
      scope: req.body?.scope,
      expiresInDays: req.body?.expiresInDays ?? null,
    })
    return reply.code(201).send(created)
  })

  app.get('/api-keys/mine', async (req) => listApiKeys(req.db, app.fga, req.user.sub, { ownerUserId: req.user.sub }))

  // Every key in the tenant. Admin only: it reveals who automates what.
  app.get('/api-keys', async (req) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    return listApiKeys(req.db, app.fga, req.user.sub)
  })

  app.delete<{ Params: { id: string } }>('/api-keys/:id', async (req, reply) => {
    const revoked = await revokeApiKey(req.db, { id: req.params.id, ownerUserId: req.user.sub })
    if (!revoked) return problem(reply, 404, 'not_found', 'not found or not owned by caller')
    return reply.code(204).send()
  })

  // Admin revoke of any member's key, kept separate from the owner-only route above.
  app.delete<{ Params: { id: string } }>('/admin/api-keys/:id', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const revoked = await revokeApiKeyAsAdmin(req.db, req.tenant, { id: req.params.id, actorSub: req.user.sub })
    if (!revoked) return problem(reply, 404, 'not_found', 'not found')
    return reply.code(204).send()
  })

  // Tenant API key policy. Members read the same values through /api-keys/policy. Who may issue keys
  // is configured through roles, elsewhere.
  app.get('/admin/api-policy', async (req) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    return { maxScope: await getApiKeyMaxScope(req.db), maxAgeDays: await getApiKeyMaxAgeDays(req.db) }
  })

  app.patch<{ Body: { maxScope?: ApiScope; maxAgeDays?: number | null } }>('/admin/api-policy', async (req, reply) => {
    // Checked up front too, or an empty body would give a non-admin a 204.
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    // Each field is optional so the two settings can be saved independently.
    if (req.body?.maxScope !== undefined) {
      await setApiKeyMaxScope(req.db, app.fga, { tenantId: req.tenant.id, userId: req.user.sub, maxScope: req.body.maxScope })
    }
    // `null` removes the limit, and an absent field leaves it unchanged.
    if (req.body?.maxAgeDays !== undefined) {
      await setApiKeyMaxAgeDays(req.db, app.fga, { tenantId: req.tenant.id, userId: req.user.sub, maxAgeDays: req.body.maxAgeDays })
    }
    return reply.code(204).send()
  })

  // What the caller may do, so the UI can show only options the server will accept. `canIssue` uses
  // the same check as POST /api-keys.
  app.get('/api-keys/policy', async (req) => {
    const canIssue = await isApiKeyIssuer(app.fga, req.user.sub, req.tenant.id)
    return { canIssue, maxScope: await getApiKeyMaxScope(req.db), maxAgeDays: await getApiKeyMaxAgeDays(req.db) }
  })
}
