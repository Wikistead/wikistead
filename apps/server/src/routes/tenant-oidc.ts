import type { FastifyInstance } from 'fastify'
import { randomUUID } from 'node:crypto'
import { requireTenantAdmin } from '@wikistead/authz'
import type { OpenFgaClient } from '@openfga/sdk'
import { emit } from '@wikistead/events'
import { encryptSecret } from '../auth/secret-crypto.js'
import { safeFetchJson } from '../safe-fetch.js'
import { loginMethodCeiling, assertClosingIsSafe } from '../auth/login-methods.js'
import type { TenantDb } from '../db/index.js'
import { auditIfEntitled } from '../audit/sink.js'
import { requireSecretForNewClient } from '../auth/connection-identity.js'
import { readBoolEnv } from '../env-bool.js'

// Tenant OIDC (member SSO) settings, admin only, available on every plan. The main risk is
// lockout, since a broken IdP config breaks every new login:
//   - Enabling requires a passing discovery check (validateIssuer).
//   - No fallback to the platform IdP when tenant OIDC is enabled and broken. That would
//     authenticate against the wrong directory. An admin's existing session can still fix it.
//   - The client secret is write-only: GET never returns it, and PATCH keeps it unless a new
//     value (or null, for a public client) is supplied. A new issuer or client id needs it again.
export interface TenantOidcView {
  issuer: string; clientId: string; scopes: string; redirectUri: string; enabled: boolean; hasSecret: boolean
  groupsClaim: string | null // id_token claim for groups (null → default 'groups')
}

// Fetch the issuer's discovery document and check the core endpoints. Returns null on success or
// an error string. The issuer is admin-supplied, so the fetch goes through the SSRF guard
// (https only, no private or metadata IPs, connection pinned to the validated IP), sends no
// credentials, refuses redirects and caps the body. Private-network issuers require the operator
// setting OIDC_ALLOW_PRIVATE_ISSUER. The fetcher is injectable for integration tests only.
export type DiscoveryFetch = typeof safeFetchJson
export async function validateIssuer(issuer: string, fetchJson: DiscoveryFetch = safeFetchJson): Promise<string | null> {
  let url: string
  try {
    const base = issuer.endsWith('/') ? issuer : `${issuer}/`
    url = new URL('.well-known/openid-configuration', base).toString()
  } catch {
    return 'invalid issuer URL'
  }
  // Read at call time so it can differ per deployment and test run.
  const allowPrivate = readBoolEnv('OIDC_ALLOW_PRIVATE_ISSUER', process.env.OIDC_ALLOW_PRIVATE_ISSUER)
  try {
    const doc = (await fetchJson(url, { allowPrivate, timeoutMs: 5000, maxBytes: 256 * 1024 })) as {
      authorization_endpoint?: string; token_endpoint?: string; jwks_uri?: string
    }
    if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) return 'discovery is missing required endpoints'
    return null
  } catch (e) {
    const code = (e as { code?: string }).code
    if (code === 'scheme_blocked') return 'issuer must be an https URL'
    if (code === 'ssrf_blocked') return 'issuer address is not allowed (private/internal)'
    if (code === 'dns_unresolved') return 'could not resolve the issuer host'
    if (code === 'body_too_large') return 'discovery document is too large'
    return 'could not reach the issuer discovery document'
  }
}

export async function getTenantOidc(db: TenantDb): Promise<TenantOidcView | null> {
  const [row] = await db.sql<{ issuer: string; client_id: string; client_secret_enc: string | null; scopes: string; redirect_uri: string; enabled: boolean; groups_claim: string | null }[]>`
    SELECT issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, groups_claim FROM tenant_oidc ORDER BY sort, id LIMIT 1
  `
  if (!row) return null
  return {
    issuer: row.issuer, clientId: row.client_id, scopes: row.scopes,
    redirectUri: row.redirect_uri, enabled: row.enabled, hasSecret: row.client_secret_enc != null,
    groupsClaim: row.groups_claim,
  }
}

export async function updateTenantOidc(
  db: TenantDb,
  fga: OpenFgaClient,
  args: {
    tenantId: string; userId: string;
    issuer: string; clientId: string; clientSecret?: string | null;
    scopes?: string; redirectUri?: string; enabled: boolean; groupsClaim?: string | null;
    plan: string; // the lockout guard consults SAML entitlement
    // Lets the client repeat the write after a `confirm_required` response.
    confirm?: boolean;
  },
  fetchJson: DiscoveryFetch = safeFetchJson, // injectable for tests, and prod uses the hardened default
): Promise<void> {
  await requireTenantAdmin(fga, args.userId, args.tenantId)
  const issuer = args.issuer.trim()
  const clientId = args.clientId.trim()
  // Not required (see admin-connections.ts): the redirect URI is derived per request. The column
  // is kept so an existing value survives.
  const redirectUri = (args.redirectUri ?? '').trim()
  const scopes = (args.scopes ?? '').trim() || 'openid email profile'
  const groupsClaim = args.groupsClaim?.trim() ? args.groupsClaim.trim() : null // null → default 'groups'
  if (!issuer || !clientId) {
    throw Object.assign(new Error('issuer and client id are required'), { statusCode: 400 })
  }
  // Enabling a broken IdP would lock everyone out, so validate discovery first.
  if (args.enabled) {
    const err = await validateIssuer(issuer, fetchJson)
    if (err) throw Object.assign(new Error(err), { statusCode: 400, code: 'oidc_unreachable' })
  }
  // A non-empty secret sets it, null clears it (public client), undefined or '' keeps it.
  // This legacy endpoint manages the tenant's first connection (ORDER BY sort, id, as every
  // read path does).
  const [existing] = await db.sql<{ id: string; issuer: string; client_id: string; enabled: boolean; preset: string | null }[]>`
    SELECT id, issuer, client_id, enabled, preset FROM tenant_oidc WHERE tenant_id = ${args.tenantId} ORDER BY sort, id LIMIT 1
  `
  // This legacy form only understands the legacy shape. Editing a preset connection here would
  // change its issuer while the login screen keeps the preset's branding ("Continue with
  // Google"), so preset rows are managed through the connections endpoints.
  if (existing?.preset != null) {
    throw Object.assign(new Error('this connection is managed on the Login connections surface'), { statusCode: 409, code: 'managed_connection' })
  }
  if (existing) requireSecretForNewClient(existing, { issuer, clientId, clientSecret: args.clientSecret })
  // Lockout guard: refuse a disable that would leave no effective way to sign in, which no
  // discovery check would catch. An already-disabled row may still be edited, and when the
  // ceiling already excludes tenant OIDC the guard does not apply. This is the same
  // per-connection guard the connections and SAML endpoints use, so another live connection
  // keeps the disable allowed.
  if (!args.enabled && existing?.enabled && loginMethodCeiling().has('tenant-oidc')) {
    await assertClosingIsSafe(db, { id: args.tenantId, plan: args.plan }, { id: existing.id, live: true }, { confirm: args.confirm })
  }
  // A tenant can have several connections (uuid PK), so there is no ON CONFLICT upsert: this
  // updates its row by id or creates one (not marked `bootstrap_eligible`). An advisory lock and a
  // re-read under it keep two concurrent first saves from creating two connections.
  await db.tx(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${'tenant-oidc-save:' + args.tenantId})::bigint)`
    const [row] = await tx<{
      id: string; issuer: string; client_id: string; client_secret_enc: string | null
      scopes: string; enabled: boolean; groups_claim: string | null
    }[]>`
      SELECT id, issuer, client_id, client_secret_enc, scopes, enabled, groups_claim
      FROM tenant_oidc WHERE tenant_id = ${args.tenantId} ORDER BY sort, id LIMIT 1 FOR UPDATE`
    // Asked again of the locked row, which is the one whose secret would be kept.
    if (row) requireSecretForNewClient(row, { issuer, clientId, clientSecret: args.clientSecret })
    const secretEnc = args.clientSecret === null ? null
      : args.clientSecret ? encryptSecret(args.clientSecret) : row?.client_secret_enc ?? null
    const audit = async (action: string, id: string, changed?: string[]) => {
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, {
        actor: `user:${args.userId}`, action, target: `connection:${id}`,
        ...(changed ? { changes: { connection_fields: { from: null, to: changed.join(',') } } } : {}),
      })
    }
    if (row) {
      await tx`
        UPDATE tenant_oidc SET
          issuer = ${issuer}, client_id = ${clientId}, client_secret_enc = ${secretEnc},
          scopes = ${scopes}, redirect_uri = ${redirectUri}, enabled = ${args.enabled},
          groups_claim = ${groupsClaim}, updated_at = now()
        WHERE id = ${row.id}
      `
      const changed = [
        issuer !== row.issuer && 'issuer', clientId !== row.client_id && 'client_id', secretEnc !== row.client_secret_enc && 'client_secret',
        scopes !== row.scopes && 'scopes', args.enabled !== row.enabled && 'enabled', groupsClaim !== row.groups_claim && 'groups_claim',
      ].filter((f): f is string => f !== false)
      if (changed.length > 0) await audit('connection.updated', row.id, changed)
    } else {
      const id = randomUUID()
      // Trusted for groups: this row is the tenant's IdP, and defaulting to false would disable
      // group sync, default roles and admin mappings with no way to re-enable them here.
      await tx`
        INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, groups_claim, trust_groups)
        VALUES (${id}, ${args.tenantId}, ${issuer}, ${clientId}, ${secretEnc}, ${scopes}, ${redirectUri}, ${args.enabled}, ${groupsClaim}, true)
      `
      await audit('connection.created', id)
    }
  })
  emit({ type: 'tenant.oidc_updated', tenantId: args.tenantId, actorId: args.userId, enabled: args.enabled })
}

export async function tenantOidcPlugin(app: FastifyInstance) {
  app.get('/admin/oidc', async (req) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    return getTenantOidc(req.db)
  })

  app.patch<{ Body: { issuer: string; clientId: string; clientSecret?: string | null; scopes?: string; redirectUri?: string; enabled: boolean; groupsClaim?: string | null } }>('/admin/oidc', async (req, reply) => {
    await updateTenantOidc(req.db, app.fga, {
      tenantId: req.tenant.id, userId: req.user.sub,
      issuer: req.body?.issuer ?? '', clientId: req.body?.clientId ?? '',
      clientSecret: req.body?.clientSecret, scopes: req.body?.scopes,
      redirectUri: req.body?.redirectUri ?? '', enabled: !!req.body?.enabled,
      groupsClaim: req.body?.groupsClaim, plan: req.tenant.plan,
    })
    return reply.code(204).send()
  })

  // Validate an issuer without saving (the "Test connection" button).
  app.post<{ Body: { issuer: string } }>('/admin/oidc/test', async (req) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const error = await validateIssuer((req.body?.issuer ?? '').trim())
    return { ok: error === null, error }
  })
}
