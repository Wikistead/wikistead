import type { FastifyInstance } from 'fastify'
import { randomUUID } from 'node:crypto'
// Gated on `manage_connections`, which every admin has and which can also be granted on its own.
import { requireConnectionManager, requireTenantAdmin } from '@wikistead/authz'
import { emit } from '@wikistead/events'
import { auditIfEntitled } from '../audit/sink.js'
import { changesClient, requireSecretForNewClient } from '../auth/connection-identity.js'
import { encryptSecret } from '../auth/secret-crypto.js'
import { safeFetchJson } from '../safe-fetch.js'
import { validateIssuer, type DiscoveryFetch } from './tenant-oidc.js'
import { assertClosingIsSafe, membersStrandedByConnectionDeletion } from '../auth/login-methods.js'
import { revokeConnectionGroups } from '../auth/group-sync.js'
import { applyConnectionSupersession, SupersessionCollisionError } from '../auth/connection-rekey.js'
import { buildLogin } from '../auth/oidc.js'
import { saveState } from '../auth/oidc-state.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { boundedReason, hashSessionId, readSignInTestResult, saveSignInTestResult } from '../auth/sign-in-test.js'
import { loadTenantOidcForTest } from './auth.js'

// Admin management of a tenant's OIDC sign-in connections (RLS-scoped). SAML and platform login have
// their own routes, and the legacy /admin/oidc route edits the first of these same rows.
//
//   - Presets (google, microsoft) prefill the config and brand the button, and refuse a custom label.
//     Microsoft takes the Entra tenant ID, since the common/organizations issuers fail strict issuer
//     matching.
//   - Connections without a preset require a label (trimmed, ≤64 chars, no control or bidi characters),
//     since it renders on the unauthenticated sign-in screen.
//   - Enabling requires a passing discovery check.
//   - Disabling or deleting the last effective connection is refused.
//   - New connections prefix member subs with `wc<conn8>_`, derived from the id and immutable. The
//     legacy connection has no prefix.
//   - trust_groups defaults to false.
//   - The fields that decide who a sign-in proves (issuer, client id, groups claim, and turning on
//     trusted groups or email) need a workspace admin, not only `manage_connections`: whoever controls
//     them controls which member, or which group, a sign-in becomes.

/**
 * Maximum OIDC connections per tenant. The list is not paginated: reordering saves the full id list,
 * and every connection is a button on the sign-in screen. Enforced on create.
 */
export const MAX_OIDC_CONNECTIONS = 20

const PRESETS: Record<string, { issuer?: (p: { entraTenantId?: string }) => string }> = {
  google: { issuer: () => 'https://accounts.google.com' },
  microsoft: { issuer: (p) => `https://login.microsoftonline.com/${p.entraTenantId}/v2.0` },
}
const ENTRA_TENANT_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

// Checked on every write, enabled or not, because consumers (including the admin UI) parse the issuer
// with `new URL()`.
export function validIssuerShape(issuer: string): boolean {
  try {
    const u = new URL(issuer)
    return u.protocol === 'https:' || u.protocol === 'http:'
  } catch {
    return false
  }
}

// The label renders on the unauthenticated sign-in screen, so it is length-limited and may not contain
// bidi overrides or control characters. Empty after trimming means no label.
export function sanitizeConnectionLabel(raw: unknown): { ok: true; label: string | null } | { ok: false } {
  if (raw == null || raw === '') return { ok: true, label: null }
  if (typeof raw !== 'string') return { ok: false }
  const label = raw.trim()
  if (label === '') return { ok: true, label: null }
  if (label.length > 64) return { ok: false }
  // control chars, DEL, line/para separators, zero-width family, BOM, and the bidi-override family
  if (/[\u0000-\u001F\u007F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/.test(label)) return { ok: false }
  return { ok: true, label }
}

// wc<conn8>_: conn8 is the first 8 hex of the minted connection uuid.
export const subjectPrefixFor = (connectionId: string): string => `wc${connectionId.replace(/-/g, '').slice(0, 8)}_`

interface ConnRow {
  id: string; issuer: string; client_id: string; client_secret_enc: string | null; scopes: string
  redirect_uri: string; enabled: boolean; sort: number; label: string | null; preset: string | null
  trust_groups: boolean; trust_email: boolean; subject_prefix: string | null; groups_claim: string | null
  mcp_enabled: boolean
  last_test_succeeded_at?: Date | null
}
const toView = (r: ConnRow) => ({
  id: r.id, kind: 'oidc' as const, issuer: r.issuer, clientId: r.client_id, hasSecret: r.client_secret_enc != null,
  scopes: r.scopes, redirectUri: r.redirect_uri, enabled: r.enabled, sort: r.sort, label: r.label,
  preset: r.preset, trustGroups: r.trust_groups, trustEmail: r.trust_email,
  subjectPrefix: r.subject_prefix, groupsClaim: r.groups_claim,
  // MCP identifies a connection by its members' sub prefix, so a connection without one (the legacy
  // row) cannot be restricted.
  mcpEnabled: r.mcp_enabled, mcpEnforceable: r.subject_prefix != null,
  lastTestSucceededAt: r.last_test_succeeded_at ? new Date(r.last_test_succeeded_at).toISOString() : null,
})

export async function adminConnectionsPlugin(app: FastifyInstance, opts?: { discoveryFetch?: DiscoveryFetch }) {
  const fetchJson = opts?.discoveryFetch ?? safeFetchJson

  app.get('/admin/connections', async (req) => {
    await requireConnectionManager(app.fga, req.user.sub, req.tenant.id)
    const rows = await req.db.sql<ConnRow[]>`
      SELECT id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, label, preset,
             trust_groups, trust_email, subject_prefix, groups_claim, mcp_enabled, last_test_succeeded_at
      FROM tenant_oidc ORDER BY sort, id`
    return rows.map(toView)
  })

  // Start a test sign-in through one connection, enabled or not. The OIDC state binds the test to this
  // tenant, admin and session. The callback creates no session, member or seat. Requires a browser
  // session (an API key has none to bind the result to).
  app.post<{ Params: { id: string } }>('/admin/connections/:id/test-sign-in', async (req, reply) => {
    await requireConnectionManager(app.fga, req.user.sub, req.tenant.id)
    const sid = req.cookies?.[SESSION_COOKIE]
    if (!sid) throw Object.assign(new Error('a test sign-in runs in a browser session'), { statusCode: 400, code: 'session_required' })
    const conn = await loadTenantOidcForTest(req.db, req.params.id).catch(() => null)
    if (!conn) throw Object.assign(new Error('not found'), { statusCode: 404 })
    const binding = { adminSub: req.user.sub, sidHash: hashSessionId(sid) }
    try {
      const { url, state, nonce, codeVerifier } = await buildLogin(conn.cfg, `${req.protocol}://${req.headers.host}/auth/callback`)
      await saveState(app.valkey, state, {
        nonce, codeVerifier, tenantId: req.tenant.id, returnTo: '/admin/auth', viaTenantOidc: true,
        connectionId: req.params.id, test: binding,
      })
      return reply.send({ url })
    } catch (e) {
      // Discovery failed, so report it on the same result page as other failures.
      const id = await saveSignInTestResult(app.valkey, {
        tenantId: req.tenant.id, connectionId: req.params.id, kind: 'oidc', ...binding,
        at: new Date().toISOString(), ok: false, error: boundedReason(`discovery failed: ${(e as Error)?.message ?? e}`), claims: null,
      })
      return reply.send({ url: `/admin/auth/test-result/${encodeURIComponent(id)}` })
    }
  })

  // A test result (OIDC or SAML), visible only to the session that started it. Anyone else gets 404.
  app.get<{ Params: { id: string } }>('/admin/sign-in-tests/:id', async (req) => {
    await requireConnectionManager(app.fga, req.user.sub, req.tenant.id)
    const r = await readSignInTestResult(app.valkey, req.tenant.id, req.params.id, { sub: req.user.sub, sid: req.cookies?.[SESSION_COOKIE] })
    if (!r) throw Object.assign(new Error('not found'), { statusCode: 404 })
    let connectionName: string | null = null
    if (r.kind === 'oidc') {
      const [row] = await req.db.sql<{ label: string | null; preset: string | null; issuer: string }[]>`
        SELECT label, preset, issuer FROM tenant_oidc WHERE id = ${r.connectionId}`
      if (row) connectionName = row.preset === 'google' ? 'Google' : row.preset === 'microsoft' ? 'Microsoft' : row.label ?? row.issuer
    }
    return { kind: r.kind, connectionId: r.connectionId, connectionName, ok: r.ok, error: r.error, claims: r.claims, at: r.at }
  })

  app.post<{ Body: {
    preset?: string; issuer?: string; clientId?: string; clientSecret?: string | null; redirectUri?: string
    scopes?: string; label?: string; entraTenantId?: string; enabled?: boolean
    trustGroups?: boolean; trustEmail?: boolean; groupsClaim?: string | null
  } }>('/admin/connections', async (req, reply) => {
    await requireConnectionManager(app.fga, req.user.sub, req.tenant.id)
    // The cap is checked before field validation so it is the error the admin sees.
    const [{ held }] = await req.db.sql<[{ held: number }]>`
      SELECT COUNT(*)::int AS held FROM tenant_oidc`
    if (held >= MAX_OIDC_CONNECTIONS) {
      // A re-key needs the old and new connections side by side, and deleting the old one first loses
      // the subject_prefix it needs, so the message warns against that.
      throw Object.assign(
        new Error(`this workspace already has ${MAX_OIDC_CONNECTIONS} connections — free a slot before adding another. `
          + `If you're replacing one, do not delete it first: declaring a re-key needs both connections present, and deleting removes that option.`),
        { statusCode: 409, code: 'connection_limit_reached' })
    }
    const b = req.body ?? {}
    const preset = b.preset ?? null
    if (preset !== null && !(preset in PRESETS)) {
      throw Object.assign(new Error('unknown preset'), { statusCode: 400 })
    }
    let issuer = (b.issuer ?? '').trim()
    if (preset === 'google') issuer = PRESETS.google!.issuer!({})
    if (preset === 'microsoft') {
      if (!b.entraTenantId || !ENTRA_TENANT_RE.test(b.entraTenantId)) {
        throw Object.assign(new Error('the Microsoft preset requires the Entra tenant id (a GUID)'), { statusCode: 400 })
      }
      issuer = PRESETS.microsoft!.issuer!({ entraTenantId: b.entraTenantId.toLowerCase() })
    }
    if (preset !== null && b.label != null && b.label !== '') {
      throw Object.assign(new Error('a preset connection wears its own branding — labels are for preset-less connections'), { statusCode: 400 })
    }
    const labelRes = sanitizeConnectionLabel(b.label)
    if (!labelRes.ok) throw Object.assign(new Error('invalid label'), { statusCode: 400 })
    // Without a label, two preset-less connections would show identical generic buttons on the
    // sign-in screen.
    if (preset === null && labelRes.label === null) {
      throw Object.assign(new Error('a connection without a preset needs a label: it is what the sign-in screen calls it'),
        { statusCode: 400, code: 'label_required' })
    }
    const clientId = (b.clientId ?? '').trim()
    // Optional and unused: the login flow derives the redirect URI from the request. Still stored when
    // older clients send it.
    const redirectUri = (b.redirectUri ?? '').trim()
    if (!issuer || !clientId) {
      throw Object.assign(new Error('issuer and client id are required'), { statusCode: 400 })
    }
    if (!validIssuerShape(issuer)) {
      throw Object.assign(new Error('issuer must be an http(s) URL'), { statusCode: 400 })
    }
    if (b.trustGroups === true || b.trustEmail === true) await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const enabled = b.enabled === true
    if (enabled) {
      const err = await validateIssuer(issuer, fetchJson)
      if (err) throw Object.assign(new Error(err), { statusCode: 400, code: 'oidc_unreachable' })
    }
    // The prefix uses only 8 hex digits of the uuid. A collision is very unlikely but would merge
    // identities, so pick a new id if one occurs.
    let id = randomUUID()
    for (let tries = 0; tries < 5; tries++) {
      const [dup] = await req.db.sql<{ id: string }[]>`SELECT id FROM tenant_oidc WHERE subject_prefix = ${subjectPrefixFor(id)} LIMIT 1`
      if (!dup) break
      id = randomUUID()
    }
    const [{ next }] = await req.db.sql<[{ next: number }]>`
      SELECT COALESCE(MAX(sort) + 1, 0)::int AS next FROM tenant_oidc`
    await req.db.tx(async (tx) => {
      await tx`
      INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri,
                               enabled, sort, label, preset, trust_groups, trust_email, subject_prefix, groups_claim)
      VALUES (${id}, ${req.tenant.id}, ${issuer}, ${clientId}, ${b.clientSecret ? encryptSecret(b.clientSecret) : null},
              ${(b.scopes ?? '').trim() || 'openid email profile'}, ${redirectUri}, ${enabled},
              ${next}, ${labelRes.label}, ${preset}, ${b.trustGroups === true}, ${b.trustEmail === true},
              ${subjectPrefixFor(id)}, ${b.groupsClaim?.trim() || null})
    `
      await auditIfEntitled(tx, req.tenant, { actor: `user:${req.user.sub}`, action: 'connection.created', target: `connection:${id}` })
    })
    emit({ type: 'tenant.oidc_updated', tenantId: req.tenant.id, actorId: req.user.sub, enabled })
    return reply.code(201).send({ id })
  })

  app.patch<{ Params: { id: string }; Body: {
    issuer?: string; clientId?: string; clientSecret?: string | null; redirectUri?: string; scopes?: string
    label?: string | null; enabled?: boolean; trustGroups?: boolean; trustEmail?: boolean; groupsClaim?: string | null
    mcpEnabled?: boolean
    confirm?: boolean // set when repeating a write after confirm_required
  } }>('/admin/connections/:id', async (req, reply) => {
    await requireConnectionManager(app.fga, req.user.sub, req.tenant.id)
    const [row] = await req.db.sql<ConnRow[]>`
      SELECT id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, label, preset,
             trust_groups, trust_email, subject_prefix, groups_claim, mcp_enabled
      FROM tenant_oidc WHERE id = ${req.params.id}`
    if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })
    const b = req.body ?? {}
    if (row.preset !== null && b.label != null && b.label !== '') {
      throw Object.assign(new Error('a preset connection wears its own branding — labels are for preset-less connections'), { statusCode: 400 })
    }
    const labelRes = b.label !== undefined ? sanitizeConnectionLabel(b.label) : { ok: true as const, label: row.label }
    if (!labelRes.ok) throw Object.assign(new Error('invalid label'), { statusCode: 400 })
    // Same rule as create. This applies even when the request does not touch the label, so an unnamed
    // legacy row must be named before any other edit.
    if (row.preset === null && labelRes.label === null) {
      throw Object.assign(new Error('a connection without a preset needs a label: it is what the sign-in screen calls it'),
        { statusCode: 400, code: 'label_required' })
    }
    const issuer = (b.issuer ?? row.issuer).trim()
    if (b.issuer !== undefined && !validIssuerShape(issuer)) {
      throw Object.assign(new Error('issuer must be an http(s) URL'), { statusCode: 400 })
    }
    const clientId = (b.clientId ?? row.client_id).trim()
    const groupsClaim = b.groupsClaim !== undefined ? (b.groupsClaim?.trim() || null) : row.groups_claim
    const trustGroups = b.trustGroups ?? row.trust_groups
    const trustEmail = b.trustEmail ?? row.trust_email
    // Compared by value, so a form that repeats the stored values stays delegated.
    if (changesClient(row, { issuer, clientId }) || groupsClaim !== row.groups_claim
      || (trustGroups && !row.trust_groups) || (trustEmail && !row.trust_email)) {
      await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    }
    requireSecretForNewClient(row, { issuer, clientId, clientSecret: b.clientSecret })
    const enabled = b.enabled ?? row.enabled
    if (enabled && (b.enabled === true || b.issuer !== undefined)) {
      const err = await validateIssuer(issuer, fetchJson)
      if (err) throw Object.assign(new Error(err), { statusCode: 400, code: 'oidc_unreachable' })
    }
    if (b.enabled === false && row.enabled) await assertClosingIsSafe(req.db, req.tenant, { id: row.id, live: true }, { confirm: b.confirm })
    let secretEnc = row.client_secret_enc
    if (b.clientSecret === null) secretEnc = null
    else if (b.clientSecret) secretEnc = encryptSecret(b.clientSecret)
    const scopes = (b.scopes ?? row.scopes).trim() || 'openid email profile'
    const mcpEnabled = b.mcpEnabled ?? row.mcp_enabled
    const changed = [
      issuer !== row.issuer && 'issuer', clientId !== row.client_id && 'client_id', secretEnc !== row.client_secret_enc && 'client_secret',
      scopes !== row.scopes && 'scopes', enabled !== row.enabled && 'enabled', labelRes.label !== row.label && 'label',
      trustGroups !== row.trust_groups && 'trust_groups', trustEmail !== row.trust_email && 'trust_email',
      groupsClaim !== row.groups_claim && 'groups_claim', mcpEnabled !== row.mcp_enabled && 'mcp_enabled',
    ].filter((f): f is string => f !== false)
    await req.db.tx(async (tx) => {
      // The WHERE repeats the identity fields the checks above ran against, so a concurrent change to
      // them cannot be overwritten with values nobody authorized.
      const written = await tx`
        UPDATE tenant_oidc SET
          issuer = ${issuer}, client_id = ${clientId}, client_secret_enc = ${secretEnc},
          scopes = ${scopes}, redirect_uri = ${(b.redirectUri ?? row.redirect_uri).trim()},
          enabled = ${enabled}, label = ${labelRes.label},
          trust_groups = ${trustGroups}, trust_email = ${trustEmail}, groups_claim = ${groupsClaim},
          mcp_enabled = ${mcpEnabled},
          updated_at = now()
        WHERE id = ${row.id} AND issuer = ${row.issuer} AND client_id = ${row.client_id}
          AND groups_claim IS NOT DISTINCT FROM ${row.groups_claim}
          AND trust_groups = ${row.trust_groups} AND trust_email = ${row.trust_email}`
      if (written.count === 0) {
        throw Object.assign(new Error('this connection was changed by someone else; reload and try again'), { statusCode: 409, code: 'connection_changed' })
      }
      // Revoking trust removes synced groups immediately, because the member's next sign-in may
      // never come through this connection. Same transaction as the row update.
      if (b.trustGroups === false && row.trust_groups) {
        await revokeConnectionGroups(tx, app.fga, req.tenant.id, row.id)
      }
      if (changed.length > 0) {
        // Field names only: an issuer or a client id is not the ledger's to publish.
        await auditIfEntitled(tx, req.tenant, {
          actor: `user:${req.user.sub}`, action: 'connection.updated', target: `connection:${row.id}`,
          changes: { connection_fields: { from: null, to: changed.join(',') } },
        })
      }
    })
    emit({ type: 'tenant.oidc_updated', tenantId: req.tenant.id, actorId: req.user.sub, enabled })
    return reply.code(204).send()
  })

  app.delete<{ Params: { id: string }; Querystring: { confirm?: string } }>('/admin/connections/:id', async (req, reply) => {
    await requireConnectionManager(app.fga, req.user.sub, req.tenant.id)
    // Deleting an already-disabled connection removes no sign-in method, so the guard needs `enabled`.
    const [row] = await req.db.sql<{ id: string; enabled: boolean }[]>`SELECT id, enabled FROM tenant_oidc WHERE id = ${req.params.id}`
    if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })
    // DELETE has no body, so confirmation comes in the query string.
    const confirmed = req.query?.confirm === '1'
    await assertClosingIsSafe(req.db, req.tenant, { id: row.id, live: row.enabled }, { confirm: confirmed })
    // Per-member check: would anyone who can only sign in through this connection be locked out?
    // Uses its own code so the UI can name those members, and `?confirm=1` overrides both checks.
    const stranded = await membersStrandedByConnectionDeletion(req.db, req.tenant, row.id)
    if (stranded.length > 0 && !confirmed) {
      // Fastify's default error shape drops custom properties, so send the body directly.
      return reply.code(409).send({
        error: 'Conflict',
        message: 'this would strand a member with no other way in. Confirm to continue.',
        code: 'members_stranded',
        strandedSubs: stranded,
      })
    }
    // Members keep their rows and grants. Re-creating the connection does not reconnect their
    // identities, because the new id yields a new subject_prefix. The UI warns about this.
    //
    // `member_identities.connection_id` has no FK (it can reference several tables), so its rows are
    // deleted in the same transaction. Group sync is revoked there too.
    await req.db.tx(async (tx) => {
      await revokeConnectionGroups(tx, app.fga, req.tenant.id, row.id)
      await tx`DELETE FROM member_identities WHERE tenant_id = ${req.tenant.id} AND connection_id = ${row.id}`
      await tx`DELETE FROM tenant_oidc WHERE id = ${row.id}`
      await auditIfEntitled(tx, req.tenant, { actor: `user:${req.user.sub}`, action: 'connection.deleted', target: `connection:${row.id}` })
    })
    emit({ type: 'tenant.oidc_updated', tenantId: req.tenant.id, actorId: req.user.sub, enabled: false })
    return reply.code(204).send()
  })

  // Declares that connection `:id` supersedes `oldConnectionId`, so members of the old connection can
  // still sign in after it is replaced.
  app.post<{ Params: { id: string }; Body: { oldConnectionId?: string } }>('/admin/connections/:id/supersede', async (req, reply) => {
    await requireConnectionManager(app.fga, req.user.sub, req.tenant.id)
    const oldConnectionId = req.body?.oldConnectionId
    if (!oldConnectionId) throw Object.assign(new Error('oldConnectionId is required'), { statusCode: 400 })
    try {
      const result = await applyConnectionSupersession(req.db, req.tenant, req.user.sub, req.params.id, oldConnectionId)
      return reply.code(200).send(result)
    } catch (e) {
      // Fastify's default error handler drops custom properties, so send the collisions directly.
      if (e instanceof SupersessionCollisionError) {
        return reply.code(409).send({ error: 'Conflict', message: e.message, code: e.code, collisions: e.collisions })
      }
      throw e
    }
  })

  app.post<{ Body: { ids?: string[] } }>('/admin/connections/reorder', async (req, reply) => {
    await requireConnectionManager(app.fga, req.user.sub, req.tenant.id)
    const ids = req.body?.ids
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((i) => typeof i !== 'string')) {
      throw Object.assign(new Error('ids required'), { statusCode: 400 })
    }
    // RLS scopes the UPDATE to the tenant's rows, and unknown ids are no-ops (the list view re-reads).
    await req.db.tx(async (tx) => {
      for (let i = 0; i < ids.length; i++) {
        await tx`UPDATE tenant_oidc SET sort = ${i}, updated_at = now() WHERE id = ${ids[i]!}`
      }
    })
    return reply.code(204).send()
  })
}
