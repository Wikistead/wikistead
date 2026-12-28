import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { resolveTenantFromHost, loadTenant } from '../tenant.js'
import { acquireTenantDb } from '../db/index.js'
import type { TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'
import { mintMemberCollabToken } from '@wikistead/auth'
import { SESSION_COOKIE, destroySession, establishMemberSession, readSession, sessionCookieOptions } from '../auth/session.js'
import { coarseDevice } from '../auth/user-agent.js'
import { buildLogin, exchangeCode, exchangeCodeWithAuthentication, loadPlatformOidc, platformOidcTrustsEmail, type TenantOidcConfig } from '../auth/oidc.js'
import {
  ACCOUNT_ACR_MFA, REAUTH_MAX_AGE_S, isDeclaredAccountIssuer, reauthAuthTimeAcceptable, writeReauthGrant,
} from '../auth/account-issuer-proof.js'
import { accountAmrMeets, accountDoorFor, secondFactorStance, sessionCameThroughAccountIssuer } from '../auth/factor-policy.js'
import { saveState, consumeState, type OidcLoginState } from '../auth/oidc-state.js'
import { safeReturnTo } from '../auth/return-to.js'
import { decryptSecret } from '../auth/secret-crypto.js'
import { acceptInvite, withInviteEmailTrust } from '../auth/invites.js'
import { resolveAvailableLogin, resolveLoginConnections, memberHasAnotherWayIn, localLoginEnabled, loginMethodCeiling, connectionAdmitsSubject } from '../auth/login-methods.js'
import { tenantCanDeliverMail } from '../email/index.js'
import { platformMayAssertAccountSub, platformSubjectNamespace } from '../auth/platform-subject-namespace.js'
import { findMemberIdentityLink, linkMemberIdentity, listLinkedConnectionIds, unlinkMemberIdentity } from '../auth/member-identities.js'
import { revokeMemberConnectionSlice } from '../auth/group-sync.js'
import { reauthenticated, locked, countFailure, FACTOR_VERIFY_LOCK_S } from './second-factor.js'
import { auditIfEntitled } from '../audit/sink.js'
import { resolveSsoStance, isSsoExempt } from '../auth/sso-stance.js'
import { tenantBaseUrl } from '../email/base-url.js'
import { canonicalOriginOf, canonicalRedirectTarget, redirectToCanonicalHost } from '../tenant-canonical-redirect.js'
import { isConnectionManager } from '@wikistead/authz'
import { boundedReason, describeWouldMatch, hashSessionId, oidcMemberSubFor, recordSignInTestSuccess, saveSignInTestResult, type SignInTestClaims } from '../auth/sign-in-test.js'
import { NOT_MEMBER_NOTICE_COOKIE, saveNotMemberNotice, readNotMemberNotice, switchAccountPrompt } from '../auth/not-member-notice.js'
import { problem, problemFromLegacy, tooManyRequests } from '../problem.js'

async function resolveTenant(host: string | undefined): Promise<Tenant | null> {
  const { slug, domain } = resolveTenantFromHost(host ?? '')
  return loadTenant(slug, domain)
}

// The tenant's own IdP: its first enabled connection, matching the order of the connection list.
// Picking the first row regardless of `enabled` would diverge from that list and fail open on SSO enforcement.
async function loadTenantOidc(db: TenantDb): Promise<TenantOidcConfig | null> {
  const row = await firstEnabledTenantOidc(db)
  return row ? toOidcCfg(row) : null
}

type TenantOidcRow = { id: string; issuer: string; client_id: string; client_secret_enc: string | null; scopes: string; redirect_uri: string; enabled: boolean; groups_claim: string | null; trust_groups: boolean; trust_email: boolean; subject_prefix: string | null }

async function firstEnabledTenantOidc(db: TenantDb): Promise<TenantOidcRow | null> {
  const [row] = await db.sql<TenantOidcRow[]>`
    SELECT id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, groups_claim, trust_groups, trust_email, subject_prefix
    FROM tenant_oidc WHERE enabled ORDER BY sort, id LIMIT 1`
  return row ?? null
}

// Loads the secret-bearing config for one enabled connection. Whether the connection is effective
// is decided by the resolver's list.
async function loadTenantOidcById(db: TenantDb, id: string): Promise<TenantOidcConfig | null> {
  const [row] = await db.sql<
    { issuer: string; client_id: string; client_secret_enc: string | null; scopes: string; redirect_uri: string; enabled: boolean; groups_claim: string | null }[]
  >`SELECT issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, groups_claim FROM tenant_oidc WHERE id = ${id}`
  if (!row || !row.enabled) return null
  return toOidcCfg(row)
}

// The row a test sign-in runs against, enabled or not, so admins can test a connection before
// turning it on. Only the admin-gated test start and the callback's test branch read it.
export async function loadTenantOidcForTest(db: TenantDb, id: string): Promise<{ cfg: TenantOidcConfig; trustGroups: boolean; subjectPrefix: string | null } | null> {
  const [row] = await db.sql<TenantOidcRow[]>`
    SELECT id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, groups_claim, trust_groups, trust_email, subject_prefix
    FROM tenant_oidc WHERE id = ${id}`
  if (!row) return null
  return { cfg: toOidcCfg(row), trustGroups: row.trust_groups, subjectPrefix: row.subject_prefix }
}

function toOidcCfg(row: { issuer: string; client_id: string; client_secret_enc: string | null; scopes: string; redirect_uri: string; groups_claim: string | null }): TenantOidcConfig {
  return {
    issuer: row.issuer,
    clientId: row.client_id,
    clientSecret: row.client_secret_enc ? decryptSecret(row.client_secret_enc) : null,
    scopes: row.scopes,
    redirectUri: row.redirect_uri,
    groupsClaim: row.groups_claim ?? undefined, // defaults to 'groups'
  }
}

// Method selection lives in login-methods.ts (tenant IdP before platform). This wrapper only
// supplies the loader that decrypts the secret.
export async function resolveLogin(db: TenantDb, tenant: Tenant) {
  return resolveAvailableLogin(db, tenant, loadTenantOidc)
}

/** The account's own "your workspaces" page, or null where there is no account issuer. */
export function accountHomeUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  if (platformSubjectNamespace(env) === null || !env.PLATFORM_OIDC_ISSUER) return null
  try {
    const u = new URL(env.PLATFORM_OIDC_ISSUER)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    return `${u.origin}/accounts/continue`
  } catch {
    return null
  }
}

/**
 * Response for a host that names no workspace. Carries its own code so the app can say so, plus the
 * account's workspaces page where one exists. Both are the same for every host, so nothing leaks.
 */
export function workspaceNotFound(reply: FastifyReply): FastifyReply {
  return problem(reply, 404, 'workspace_not_found', 'tenant not found', { accountHomeUrl: accountHomeUrl() })
}

// /auth/login and /auth/callback are public (skipped by the auth hook in app.ts) and resolve the
// tenant from the Host themselves. /auth/me and /auth/logout need an existing session.
export async function authPlugin(app: FastifyInstance) {
  // Start the OIDC flow: redirect to the tenant's IdP with state/nonce/PKCE.
  app.get<{ Querystring: { returnTo?: string; invite?: string; provider?: string; connection?: string; switchAccount?: string } }>('/auth/login', async (req, reply) => {
    const tenant = await resolveTenant(req.headers.host)
    if (!tenant) return problem(reply, 404, 'not_found', 'not found')
    const db = await acquireTenantDb(tenant)
    try {
      // Move to the canonical host before minting state: redirect_uri is built from this request's
      // Host, so the whole round trip must happen on one host.
      const address = await tenantBaseUrl(db.sql, tenant)
      const canonicalTarget = canonicalRedirectTarget(address, req.headers.host ?? '', req.url, req.method)
      if (redirectToCanonicalHost(reply, canonicalTarget)) return

      // Every refusal here is the same 404 as an unknown tenant, so callers cannot probe which
      // methods or connection ids exist. ?connection=<id> starts one named connection. Without it the
      // default pick (tenant IdP before platform) applies.
      let resolved: { cfg: TenantOidcConfig; viaTenantOidc: boolean } | null = null
      let connectionId: string | undefined
      // Used to pick the `prompt` value for a "sign in with a different account" retry.
      let brand: string | null = null
      if (req.query?.connection !== undefined) {
        // An unknown connection is refused. It never falls back to the default pick.
        const conn = (await resolveLoginConnections(db, tenant)).find((c) => c.id === req.query!.connection)
        if (!conn || conn.kind === 'saml') return problem(reply, 404, 'not_found', 'not found')
        const cfg = conn.kind === 'platform' ? loadPlatformOidc() : await loadTenantOidcById(db, conn.id)
        if (!cfg) return problem(reply, 404, 'not_found', 'not found')
        resolved = { cfg, viaTenantOidc: conn.kind === 'oidc' }
        connectionId = conn.id
        brand = conn.brand
      } else {
        const available = await resolveLogin(db, tenant)
        resolved = available.oidc
        // The default pick is bound to the state too, so the callback can check it is still effective.
        if (resolved && resolved.viaTenantOidc) {
          // Read config and id from one row so the state cannot be bound to a different config
          // than the authorize URL.
          const row = await firstEnabledTenantOidc(db)
          if (!row) return problem(reply, 404, 'not_found', 'not found')
          resolved = { cfg: toOidcCfg(row), viaTenantOidc: true }
          connectionId = row.id
        } else if (resolved) {
          connectionId = 'platform'
        }
      }
      if (!resolved) return problem(reply, 404, 'not_found', 'not found')
      // Workspace switcher: a browser that already holds a live account-issuer session for this
      // tenant goes straight back in instead of minting a new session. Platform connection only, and
      // not when an invitation or account switch needs carrying.
      if (connectionId === 'platform' && !req.query?.invite && req.query?.switchAccount !== '1') {
        const sid = req.cookies?.[SESSION_COOKIE]
        const live = sid ? await readSession(app.valkey, sid) : null
        if (live && live.tenantId === tenant.id && sessionCameThroughAccountIssuer(live)) {
          return reply.header('cache-control', 'no-store').redirect(safeReturnTo(req.query?.returnTo), 303)
        }
      }
      const redirectUri = `${req.protocol}://${req.headers.host}/auth/callback`
      // `?provider=` is ignored: social providers are preset connections selected by id.
      const prompt = req.query?.switchAccount === '1' ? switchAccountPrompt(brand) : undefined
      // Carry the invite token through the round trip so the callback can accept it.
      const inviteToken = req.query?.invite || undefined
      // The account issuer also gets the invite, so a person without an account can sign up and be
      // sent back to the invitation after the state below has expired. A tenant's own IdP is a third
      // party and never sees our tokens. Acceptance still happens only in the callback.
      const extra: Record<string, string> = {}
      if (inviteToken && !resolved.viaTenantOidc && platformSubjectNamespace() !== null) extra.wks_invite = inviteToken
      if (prompt) extra.prompt = prompt
      const { url, state, nonce, codeVerifier } = await buildLogin(resolved.cfg, redirectUri, Object.keys(extra).length ? extra : undefined)
      const returnTo = safeReturnTo(req.query?.returnTo)
      await saveState(app.valkey, state, { nonce, codeVerifier, tenantId: tenant.id, returnTo, viaTenantOidc: resolved.viaTenantOidc, inviteToken, ...(connectionId ? { connectionId } : {}) })
      return reply.redirect(url)
    } catch (e) {
      // buildLogin runs OIDC discovery and throws if the IdP is unreachable or misconfigured. Redirect
      // with a vague error instead of a raw 500, and keep the detail in the server log.
      req.log.error({ err: e, tenantId: tenant.id }, 'auth/login: IdP discovery / login build failed')
      return reply.redirect('/login?error=idp_unavailable')
    } finally {
      await db.release()
    }
  })

  // What the sign-in screen should offer. Public: it renders before any session exists.
  // Returns ids, labels and brands only, with no secrets or issuer URLs.
  app.get('/auth/login-options', async (req, reply) => {
    const tenant = await resolveTenant(req.headers.host)
    if (!tenant) return workspaceNotFound(reply)
    const db = await acquireTenantDb(tenant)
    try {
      // An OIDC connection whose config cannot load (e.g. undecryptable secret) is dropped, so the
      // screen never shows a button the start route would refuse. Custom-OIDC labels are admin-authored
      // and sanitised in admin-connections.ts because this endpoint is unauthenticated.
      const connections: { id: string; kind: string; label: string | null; brand: string | null }[] = []
      for (const c of await resolveLoginConnections(db, tenant)) {
        if (c.kind === 'oidc') {
          try {
            if (!(await loadTenantOidcById(db, c.id))) continue
          } catch (e) {
            req.log.error({ err: e, tenantId: tenant.id }, 'login-options: connection config load failed — dropped from the list')
            continue
          }
        }
        connections.push({ id: c.id, kind: c.kind, label: c.label, brand: c.brand })
      }
      // `methods` is kept for compatibility and derived from the same list.
      const methods: string[] = []
      if (connections.some((c) => c.kind === 'oidc' || c.kind === 'platform')) methods.push('oidc')
      if (connections.some((c) => c.kind === 'saml')) methods.push('saml')
      // canonicalOrigin lets the screen move to the canonical host before sign-in starts, since the
      // session cookie is host-only. Null unless the tenant has a verified custom domain.
      // `mail: false` is present only when this server cannot send mail, so the screen does not promise a
      // reset link. It depends on the configuration alone, never on any address.
      const mail = tenantCanDeliverMail(tenant, app.email) ? {} : { mail: false }
      return reply.send({ methods, connections, canonicalOrigin: canonicalOriginOf(await tenantBaseUrl(db.sql, tenant)), accountHomeUrl: accountHomeUrl(), ...mail })
    } finally {
      await db.release()
    }
  })

  // Details for the sign-in screen after error=not_member: the address the IdP asserted and where
  // to retry. Readable only with the HttpOnly cookie the callback set, so typing the URL reveals nothing.
  app.get('/auth/login-notice', async (req, reply) => {
    const tenant = await resolveTenant(req.headers.host)
    if (!tenant) return problem(reply, 404, 'not_found', 'not found')
    const notice = await readNotMemberNotice(app.valkey, tenant.id, req.cookies?.[NOT_MEMBER_NOTICE_COOKIE.name])
    if (!notice) return problem(reply, 404, 'not_found', 'not found')
    return reply.send(notice)
  })

  // The callback's test branch. Every binding failure returns the same 400 as an unknown state.
  async function completeTestSignIn(req: FastifyRequest, reply: FastifyReply, tenant: Tenant, st: OidcLoginState) {
    const test = st.test!
    const sid = req.cookies?.[SESSION_COOKIE]
    const sess = sid ? await readSession(app.valkey, sid) : null
    if (!sid || !sess || sess.tenantId !== tenant.id || sess.sub !== test.adminSub || hashSessionId(sid) !== test.sidHash
      || !st.connectionId || !(await isConnectionManager(app.fga, sess.sub, tenant.id))) {
      return problemFromLegacy(reply, 400, 'invalid login state')
    }
    const connectionId = st.connectionId
    const db = await acquireTenantDb(tenant)
    try {
      const finish = async (ok: boolean, error: string | null, claims: SignInTestClaims | null) => {
        if (ok) await recordSignInTestSuccess(db, 'oidc', connectionId)
        const id = await saveSignInTestResult(app.valkey, {
          tenantId: tenant.id, connectionId, kind: 'oidc', adminSub: test.adminSub, sidHash: test.sidHash,
          at: new Date().toISOString(), ok, error, claims,
        })
        return reply.redirect(`/admin/auth/test-result/${encodeURIComponent(id)}`)
      }
      const q = (req.query ?? {}) as Record<string, string | undefined>
      // The IdP refused before issuing a code (OIDC Core §3.1.2.6). Report its error as the reason.
      if (q.error) return await finish(false, boundedReason(q.error_description ? `${q.error}: ${q.error_description}` : q.error), null)
      const conn = await loadTenantOidcForTest(db, connectionId).catch(() => null)
      if (!conn) return await finish(false, 'the connection could not be loaded (deleted, or its client secret cannot be decrypted)', null)
      let claims
      try {
        claims = await exchangeCode(conn.cfg, `${req.protocol}://${req.headers.host}${req.url}`, { state: q.state ?? '', nonce: st.nonce, codeVerifier: st.codeVerifier })
      } catch (e) {
        req.log.info({ err: e, tenantId: tenant.id }, 'auth/callback: test sign-in code exchange failed')
        const code = (e as { error?: string }).error ?? (e as { code?: string }).code
        const message = (e as Error)?.message ?? String(e)
        return await finish(false, boundedReason(code ? `${code}: ${message}` : message), null)
      }
      const { sub, reserved } = await oidcMemberSubFor(db, tenant.id, { id: connectionId, subjectPrefix: conn.subjectPrefix }, claims.sub)
      const match = await describeWouldMatch(db, app.fga, tenant.id, {
        sub, reserved, email: claims.email, emailVerified: claims.emailVerified, groups: claims.groups, groupsTrusted: conn.trustGroups,
      })
      return await finish(true, null, {
        sub: claims.sub, email: claims.email, emailVerified: claims.emailVerified, name: claims.name,
        groups: claims.groups, groupsTrusted: conn.trustGroups, memberSub: sub, match,
      })
    } finally {
      await db.release()
    }
  }

  // The callback's re-authentication branch. Creates no session. It leaves a single-use grant for the
  // requesting session if the issuer authenticated the person after the request. All failures look the same.
  async function completeIssuerReauth(req: FastifyRequest, reply: FastifyReply, tenant: Tenant, st: OidcLoginState) {
    const binding = st.reauth!
    const back = (ok: boolean) => {
      const u = new URL(st.returnTo, 'http://x')
      u.searchParams.set('reauth', ok ? 'ok' : 'failed')
      return reply.redirect(u.pathname + u.search + u.hash)
    }
    const sid = req.cookies?.[SESSION_COOKIE]
    const sess = sid ? await readSession(app.valkey, sid) : null
    if (!sid || !sess || sess.tenantId !== tenant.id || sess.sub !== binding.sub || hashSessionId(sid) !== binding.sidHash
      || !sessionCameThroughAccountIssuer(sess) || st.connectionId !== 'platform') {
      return problemFromLegacy(reply, 400, 'invalid login state')
    }
    const db = await acquireTenantDb(tenant)
    try {
      const conn = (await resolveLoginConnections(db, tenant)).find((c) => c.id === 'platform' && c.kind === 'platform')
      const cfg = conn ? loadPlatformOidc() : null
      if (!cfg || !isDeclaredAccountIssuer(true)) return back(false)
      const q = (req.query ?? {}) as Record<string, string | undefined>
      if (q.error) return back(false)
      let result
      try {
        // openid-client's `maxAge`: `auth_time` must be present and no older than REAUTH_MAX_AGE_S (OIDC Core §3.1.3.7 rule 11).
        result = await exchangeCodeWithAuthentication(cfg, `${req.protocol}://${req.headers.host}${req.url}`, {
          state: q.state ?? '', nonce: st.nonce, codeVerifier: st.codeVerifier, maxAge: REAUTH_MAX_AGE_S,
        })
      } catch (e) {
        req.log.info({ err: e, tenantId: tenant.id }, 'auth/callback: re-authentication exchange refused')
        return back(false)
      }
      // The person who authenticated must be this member: their link, or the issuer's own `wacct_` subject.
      const linked = await findMemberIdentityLink(db, tenant.id, 'platform', result.claims.sub)
      const memberSub = linked ?? (platformMayAssertAccountSub(result.claims.sub) ? result.claims.sub : null)
      if (memberSub !== binding.sub || !reauthAuthTimeAcceptable(result.authentication.authTime, binding)) {
        req.log.info({ tenantId: tenant.id, sameMember: memberSub === binding.sub }, 'auth/callback: re-authentication refused (subject or auth_time)')
        return back(false)
      }
      await writeReauthGrant(app.valkey, tenant.id, binding)
      return back(true)
    } finally {
      await db.release()
    }
  }

  // Start a re-authentication at the account issuer (`prompt=login` + `max_age`). Only a session that
  // came through the declared issuer may ask, and any other gets the usual 404.
  app.post<{ Body: { returnTo?: unknown } }>('/auth/reauth/start', async (req, reply) => {
    const sid = req.cookies?.[SESSION_COOKIE]
    const sess = sid ? await readSession(app.valkey, sid) : null
    if (!sid || !sess || sess.tenantId !== req.tenant.id || sess.sub !== req.user.sub || !sessionCameThroughAccountIssuer(sess) || !isDeclaredAccountIssuer(true)) {
      return problem(reply, 404, 'not_found', 'not found')
    }
    const conn = (await resolveLoginConnections(req.db, req.tenant)).find((c) => c.id === 'platform' && c.kind === 'platform')
    const cfg = conn ? loadPlatformOidc() : null
    if (!cfg) return problem(reply, 404, 'not_found', 'not found')
    const redirectUri = `${req.protocol}://${req.headers.host}/auth/callback`
    const { url, state, nonce, codeVerifier } = await buildLogin(cfg, redirectUri, { prompt: 'login', max_age: String(REAUTH_MAX_AGE_S) })
    await saveState(app.valkey, state, {
      nonce, codeVerifier, tenantId: req.tenant.id, returnTo: safeReturnTo(typeof req.body?.returnTo === 'string' ? req.body.returnTo : undefined),
      viaTenantOidc: false, connectionId: 'platform',
      reauth: { sub: req.user.sub, sidHash: hashSessionId(sid), startedAt: Math.floor(Date.now() / 1000) },
    })
    return reply.send({ url })
  })

  // IdP redirect target: consume state, exchange the code, check membership, establish the session.
  app.get<{ Querystring: { state?: string; code?: string } }>('/auth/callback', async (req, reply) => {
    const tenant = await resolveTenant(req.headers.host)
    if (!tenant) return problem(reply, 404, 'not_found', 'not found')

    // State is consumed once, atomically. Reject unknown, replayed or cross-tenant state before any
    // token exchange (CSRF and replay defence).
    const st = await consumeState(app.valkey, req.query?.state ?? '')
    if (!st || st.tenantId !== tenant.id) {
      return problemFromLegacy(reply, 400, 'invalid login state')
    }

    // Test sign-ins and re-authentications never sign anyone in and have their own branches.
    if (st.test) return completeTestSignIn(req, reply, tenant, st)
    if (st.reauth) return completeIssuerReauth(req, reply, tenant, st)

    const db = await acquireTenantDb(tenant)
    try {
      // Re-check the method at completion. State lives 300s, so gating only the start would leave a
      // window after a method is switched off, and falling back to another config would exchange the
      // code against a different IdP than the one that issued it. A state bound to a connection
      // completes only against that same connection while it is still effective.
      let resolved: { cfg: TenantOidcConfig; viaTenantOidc: boolean } | null = null
      // Per-connection trust settings, read from the connection the state is bound to. The platform
      // connection is the operator's own IdP, so its groups are trusted.
      let trustGroups = true
      // Off unless opted in: an absent `email_verified` claim then stays unverified.
      let trustEmail = false
      // Non-null means this login mints wc<conn8>_<externalSub> member identities.
      let subjectPrefix: string | null = null
      // A tenant_oidc id or 'platform', the key the identity link table uses.
      let connectionId: string | undefined = st.connectionId
      // Only the platform connection may admit a `wacct_` subject (see below). Derived from the
      // resolved connection, never from the request.
      let viaPlatform = false
      try {
        if (st.connectionId) {
          const conn = (await resolveLoginConnections(db, tenant)).find((c) => c.id === st.connectionId && c.kind !== 'saml')
          const cfg = conn ? (conn.kind === 'platform' ? loadPlatformOidc() : await loadTenantOidcById(db, conn.id)) : null
          if (!conn || !cfg) return problem(reply, 404, 'not_found', 'not found')
          resolved = { cfg, viaTenantOidc: conn.kind === 'oidc' }
          trustGroups = conn.trustGroups
          trustEmail = conn.trustEmail
          subjectPrefix = conn.subjectPrefix
          viaPlatform = conn.kind === 'platform'
        } else {
          // State minted before connections were bound to it (only during an upgrade).
          const available = await resolveLogin(db, tenant)
          resolved = available.oidc
          if (resolved?.viaTenantOidc) {
            const first = await firstEnabledTenantOidc(db)
            trustGroups = first?.trust_groups ?? false
            trustEmail = first?.trust_email ?? false
            subjectPrefix = first?.subject_prefix ?? null
            connectionId = first?.id
          } else if (resolved) {
            connectionId = 'platform'
            viaPlatform = true
            trustEmail = platformOidcTrustsEmail()
          }
        }
      } catch (e) {
        // A broken connection (e.g. undecryptable secret): vague error to the user, detail in the log.
        req.log.error({ err: e, tenantId: tenant.id }, 'auth/callback: connection config load failed')
        return reply.redirect('/login?error=idp_unavailable')
      }
      if (!resolved || resolved.viaTenantOidc !== st.viaTenantOidc) return problem(reply, 404, 'not_found', 'not found')

      const currentUrl = `${req.protocol}://${req.headers.host}${req.url}`
      let claims
      // How the person authenticated (amr). Only read for the declared account issuer.
      let authentication
      try {
        ;({ claims, authentication } = await exchangeCodeWithAuthentication(resolved.cfg, currentUrl, { state: req.query!.state!, nonce: st.nonce, codeVerifier: st.codeVerifier }))
      } catch (e) {
        // Log for operators (clock skew, wrong client secret, IdP outage). The user only sees a vague error.
        req.log.error({ err: e, tenantId: tenant.id }, 'auth/callback: OIDC code exchange failed')
        return reply.redirect('/login?error=auth')
      }

      // Drop groups from an untrusted connection before anything persists. Everything downstream
      // (group sync, role mapping, drift sweep) reads what the member upsert writes, so this covers all of it.
      if (!trustGroups && claims.groups !== undefined) {
        req.log.info({ tenantId: tenant.id }, 'auth/callback: groups claim dropped — the connection does not trust groups')
        claims = { ...claims, groups: [] }
      }

      // A stored link always wins over the subject minted below, looked up by the raw external subject.
      // The minted subject may belong to a different member, so it must not take precedence.
      const linkedSub = connectionId ? await findMemberIdentityLink(db, tenant.id, connectionId, claims.sub) : null

      // On a namespacing connection, validate the raw sub (same refusal as a non-member), then mint the
      // namespaced identity and mark it internal. Externally asserted reserved prefixes stay refused.
      let subMintedInternally = false
      if (linkedSub) {
        claims = { ...claims, sub: linkedSub }
        subMintedInternally = true
      } else if (viaPlatform && platformMayAssertAccountSub(claims.sub)) {
        // The platform IdP is declared to be the Wikistead account issuer, so a well-formed
        // `wacct_<uuid>` is its own namespace. Every other path still refuses the reserved prefix.
        subMintedInternally = true
      } else if (subjectPrefix) {
        const { externalSubViolation } = await import('../auth/reserved-subs.js')
        if (externalSubViolation(claims.sub)) {
          req.log.info({ tenantId: tenant.id }, 'auth/callback: raw subject refused before namespacing (reserved/oversize)')
          return reply.redirect('/login?error=access')
        }
        claims = { ...claims, sub: subjectPrefix + claims.sub }
        subMintedInternally = true
      }

      // The second-factor policy applies only to the declared account issuer. A tenant's own IdP, or a
      // self-hosted platform IdP, stays `federated` and its `amr` is not read.
      let accountDoor: 'account' | 'account+factor' | null = null
      let amr: string[] | undefined
      if (isDeclaredAccountIssuer(viaPlatform)) {
        amr = authentication.amr
        accountDoor = accountDoorFor(amr)
        const stance = await secondFactorStance(db)
        if (!accountAmrMeets(stance, amr)) {
          // No session, invite or seat. Send the person back to the issuer once with a step-up request.
          // A second shortfall ends here.
          req.log.info({ tenantId: tenant.id, stance, stepUp: st.stepUp === true }, 'auth/callback: account issuer sign-in does not meet the second-factor policy')
          if (st.stepUp) return reply.redirect('/login?error=second_factor_required')
          try {
            const redirectUri = `${req.protocol}://${req.headers.host}/auth/callback`
            const next = await buildLogin(resolved.cfg, redirectUri, { prompt: 'login', acr_values: ACCOUNT_ACR_MFA })
            await saveState(app.valkey, next.state, {
              nonce: next.nonce, codeVerifier: next.codeVerifier, tenantId: tenant.id, returnTo: st.returnTo,
              viaTenantOidc: st.viaTenantOidc, inviteToken: st.inviteToken, ...(st.connectionId ? { connectionId: st.connectionId } : {}), stepUp: true,
            })
            return reply.redirect(next.url)
          } catch (e) {
            req.log.error({ err: e, tenantId: tenant.id }, 'auth/callback: step-up start failed')
            return reply.redirect('/login?error=second_factor_required')
          }
        }
      }

      const deps = { db, fga: app.fga, valkey: app.valkey, searchDriver: app.searchDriver }
      let sid: string | null = null
      // Auto-enrolment hit an address collision. Explained to the user, since their own IdP asserted the address.
      let addressTaken = false
      // The connection released no `email` claim. Safe to explain: it says nothing about other members.
      let emailRequired = false
      let notMember = false
      try {
        sid = await establishMemberSession(deps, tenant, claims, { subMintedInternally, door: accountDoor ?? 'federated', ...(amr ? { amr } : {}), connectionId, device: coarseDevice(req.headers['user-agent']) }) // existing member → session
      } catch (e) {
        if ((e as { code?: string }).code === 'not_member') {
          notMember = true
          req.log.debug({ tenantId: tenant.id }, 'auth/callback: identity proven, not a member')
        } else if ((e as { code?: string }).code === 'address_taken') {
          addressTaken = true
          req.log.info({ tenantId: tenant.id }, 'auth/callback: auto-enrolment refused — address already belongs to a member')
        } else if ((e as { code?: string }).code === 'email_required') {
          emailRequired = true
          req.log.info({ tenantId: tenant.id }, 'auth/callback: auto-enrolment refused — connection released no email claim')
        } else {
          // Login alone never grants membership, which only the invite below can do. Logged at debug because
          // this is the normal non-member path, though it also catches real DB/FGA errors.
          req.log.debug({ err: e, tenantId: tenant.id }, 'auth/callback: no existing member session (identity proven, membership pending)')
        }
      }

      // Invite acceptance. A bad, expired, revoked or cross-tenant invite returns false, and a seat-cap
      // hit throws. Either way sid stays null and the user gets an error below.
      let seatFull = false
      // An attempt to buy the needed seat failed (e.g. card declined), as opposed to no room at all.
      let seatPurchaseFailed = false
      let inviteEmailMismatch = false
      let inviteEmailUnverified = false
      // A workspace invite link with a domain list, and a verified address outside it.
      let inviteLinkDomain = false
      // A link with approval on filed a join request: committed, no session.
      let inviteLinkPending = false
      if (!sid && st.inviteToken) {
        try {
          // The connection's "trust email" opt-in counts for the invite only (withInviteEmailTrust).
          if (await acceptInvite({ db, fga: app.fga, log: req.log, valkey: app.valkey }, tenant, st.inviteToken, withInviteEmailTrust(claims, trustEmail), { subMintedInternally })) {
            sid = await establishMemberSession(deps, tenant, claims, { subMintedInternally, door: accountDoor ?? 'federated', ...(amr ? { amr } : {}), connectionId, device: coarseDevice(req.headers['user-agent']) })
          }
        } catch (e) {
          // Invalid tokens return false without throwing, so nothing here reveals whether a token exists.
          if ((e as { code?: string }).code === 'seat_limit') seatFull = true
          else if ((e as { code?: string }).code === 'seat_purchase_failed') seatPurchaseFailed = true
          // An emailed invite accepted by a different account. Safe to report: the token holder already
          // sees the invited address on the landing page.
          else if ((e as { code?: string }).code === 'invite_email_mismatch') inviteEmailMismatch = true
          // The right address, but neither the IdP nor the connection's setting vouched for it.
          else if ((e as { code?: string }).code === 'invite_email_unverified') inviteEmailUnverified = true
          else if ((e as { code?: string }).code === 'invite_link_domain') inviteLinkDomain = true
          else if ((e as { code?: string }).code === 'invite_link_pending') inviteLinkPending = true
          else if ((e as { code?: string }).code === 'email_required') {
            emailRequired = true
            req.log.info({ tenantId: tenant.id }, 'auth/callback: invite acceptance refused — connection released no email claim')
          }
          // Any other failure (FGA, DB) is logged, and the user still gets a vague error.
          else req.log.error({ err: e, tenantId: tenant.id }, 'auth/callback: invite acceptance / session establish failed')
        }
      }

      // Login never creates an administrator. The first admin comes from signup or
      // `pnpm tenant:local-admin`, so no tenant is ever left for a first login to claim.
      // A join request was filed, and the landing page says a mail will follow.
      if (!sid && inviteLinkPending) return reply.redirect('/invite?requested=1')
      if (!sid) {
        // Only states the user can act on get a specific error. The rest stay vague to avoid
        // confirming the subject exists in the IdP.
        req.log.info({ tenantId: tenant.id, seatFull, seatPurchaseFailed, addressTaken, emailRequired, inviteEmailMismatch, inviteEmailUnverified, inviteLinkDomain, notMember }, 'auth/callback: login rejected (identity proven but no membership grant)')
        const errorParam = addressTaken ? 'address_taken' : inviteEmailMismatch ? 'invite_email_mismatch' : inviteEmailUnverified ? 'invite_email_unverified' : inviteLinkDomain ? 'invite_link_domain' : seatPurchaseFailed ? 'seat_purchase_failed' : seatFull ? 'seat_full' : emailRequired ? 'email_required' : notMember ? 'not_member' : 'access'
        if (errorParam === 'not_member') {
          // Pass the address via an HttpOnly cookie so history and logs never keep it, as a URL would.
          const noticeId = await saveNotMemberNotice(app.valkey, tenant.id, {
            email: claims.email ?? null, name: claims.name ?? null,
            retry: { kind: 'oidc', connectionId: connectionId ?? null, returnTo: st.returnTo },
          })
          reply.setCookie(NOT_MEMBER_NOTICE_COOKIE.name, noticeId, NOT_MEMBER_NOTICE_COOKIE.options(req))
        }
        return reply.redirect(`/login?error=${errorParam}`)
      }
      reply.setCookie(SESSION_COOKIE, sid, sessionCookieOptions(req))
      return reply.redirect(st.returnTo)
    } finally {
      await db.release()
    }
  })

  // The tenant's OIDC and platform connections, each marked with whether the current member has
  // linked it. Scoped to req.user.sub.
  app.get('/me/connections', async (req) => {
    const [connections, linkedIds] = await Promise.all([
      resolveLoginConnections(req.db, req.tenant),
      listLinkedConnectionIds(req.db, req.tenant.id, req.user.sub),
    ])
    const linked = new Set(linkedIds)
    return {
      connections: connections
        .filter((c) => c.kind === 'oidc' || c.kind === 'platform')
        .map((c) => ({ id: c.id, kind: c.kind, label: c.label, brand: c.brand, linked: linked.has(c.id) })),
    }
  })

  // Fixed server-side. A link round trip never takes a client-supplied returnTo.
  const LINK_RETURN_PATH = '/settings/account/security'

  // Re-authenticate, then start an OIDC round trip bound to this member. The link callback relies on
  // re-authentication having happened here, before any state exists.
  app.post<{ Params: { connectionId: string }; Body: { password?: unknown; code?: unknown; passkey?: unknown } }>(
    '/me/connections/:connectionId/link/start',
    async (req, reply) => {
      if (await locked(app.valkey, req.tenant.id, req.user.sub)) {
        return tooManyRequests(reply, { code: 'factor_locked', retryAfterS: FACTOR_VERIFY_LOCK_S, detail: 'too many attempts — try again later' })
      }
      if (!(await reauthenticated(app, req as never, req.body ?? {}))) {
        await countFailure(app.valkey, req.tenant.id, req.user.sub)
        return problem(reply, 401, 'reauth_required', 're-authenticate to link a sign-in method')
      }
      const conn = (await resolveLoginConnections(req.db, req.tenant))
        .find((c) => c.id === req.params.connectionId && (c.kind === 'oidc' || c.kind === 'platform'))
      const cfg = conn ? (conn.kind === 'platform' ? loadPlatformOidc() : await loadTenantOidcById(req.db, conn.id)) : null
      // Unknown, disabled and wrong-kind ids all get the same 404.
      if (!conn || !cfg) return problem(reply, 404, 'not_found', 'not found')
      const redirectUri = `${req.protocol}://${req.headers.host}/auth/link-callback`
      const { url, state, nonce, codeVerifier } = await buildLogin(cfg, redirectUri)
      await saveState(app.valkey, state, {
        nonce, codeVerifier, tenantId: req.tenant.id, returnTo: LINK_RETURN_PATH,
        viaTenantOidc: conn.kind === 'oidc', connectionId: conn.id, linkMemberSub: req.user.sub,
      })
      return reply.send({ url })
    },
  )

  // A member removes their own link after re-authenticating. Refused if it would leave them no way
  // to sign in. `memberHasAnotherWayIn` ignores local credentials, so that half is checked here.
  app.delete<{ Params: { connectionId: string }; Body: { password?: unknown; code?: unknown; passkey?: unknown } }>(
    '/me/connections/:connectionId/link',
    async (req, reply) => {
      if (await locked(app.valkey, req.tenant.id, req.user.sub)) {
        return tooManyRequests(reply, { code: 'factor_locked', retryAfterS: FACTOR_VERIFY_LOCK_S, detail: 'too many attempts — try again later' })
      }
      if (!(await reauthenticated(app, req as never, req.body ?? {}))) {
        await countFailure(app.valkey, req.tenant.id, req.user.sub)
        return problem(reply, 401, 'reauth_required', 're-authenticate to remove a sign-in method')
      }
      const linked = await listLinkedConnectionIds(req.db, req.tenant.id, req.user.sub)
      if (!linked.includes(req.params.connectionId)) return problem(reply, 404, 'not_found', 'not found')

      const [cred] = await req.db.sql<[{ member_sub: string }?]>`
        SELECT member_sub FROM local_credentials WHERE tenant_id = ${req.tenant.id} AND member_sub = ${req.user.sub}`
      // A credential counts only if password sign-in would actually accept it: the ceiling allows
      // `local`, it is enabled, and under an enforced SSO stance the member is exempt. Same checks as
      // the password login route.
      const credentialWorks = cred && loginMethodCeiling().has('local')
        ? await (async () => {
            const enabled = await localLoginEnabled(req.db)
            if (!enabled) return false
            const stance = await resolveSsoStance(req.db, req.tenant)
            return !stance.biting || (await isSsoExempt(req.db, req.user.sub))
          })()
        : false
      if (!credentialWorks && !(await memberHasAnotherWayIn(req.db, req.tenant, req.user.sub, { excludeLinkOnly: req.params.connectionId }))) {
        return problem(reply, 409, 'last_way_in', 'this is your only way to sign in — add another sign-in method first')
      }

      // Unlink, audit and group revoke share one transaction so the revoke is atomic with the delete.
      // Elsewhere audits run in their own tx because postgres.js re-raises a swallowed statement error
      // at COMMIT. If that bites here, move the audit (not the revoke) out.
      const removed = await req.db.tx(async (tx) => {
        const removed = await unlinkMemberIdentity(tx, req.tenant.id, req.params.connectionId, req.user.sub, { send: true, device: coarseDevice(req.headers['user-agent']) })
        if (!removed) return false
        // Being in the effective list only means the connection works for the tenant. Ask whether it
        // still admits this member's subject. Otherwise its group slice would never be revoked.
        const effective = await resolveLoginConnections({ sql: tx } as never, req.tenant)
        const conn = effective.find((c) => c.id === req.params.connectionId)
        const stillAdmitsThisSub = conn ? connectionAdmitsSubject(conn, req.user.sub) : false
        // Audit first: the revoke also writes to FGA, outside the tx, so a failing audit must abort
        // before that call.
        await auditIfEntitled(tx, req.tenant, {
          actor: `user:${req.user.sub}`, action: 'member.identity_unlinked', target: `member:${req.user.sub}`,
        })
        if (!stillAdmitsThisSub) {
          await revokeMemberConnectionSlice(tx, app.fga, req.tenant.id, req.params.connectionId, req.user.sub)
        }
        return true
      })
      if (!removed) return problem(reply, 404, 'not_found', 'not found')
      return reply.code(204).send()
    },
  )

  // IdP redirect target for linking. Public in app.ts's hook because this handler checks the session
  // itself and requires the member who started the link. Accepting any valid session would let an
  // attacker start a link and have a victim's session complete it (login CSRF).
  app.get<{ Querystring: { state?: string; code?: string } }>('/auth/link-callback', async (req, reply) => {
    const tenant = await resolveTenant(req.headers.host)
    if (!tenant) return problem(reply, 404, 'not_found', 'not found')

    // Consume state first, as in /auth/callback.
    const st = await consumeState(app.valkey, req.query?.state ?? '')
    if (!st || st.tenantId !== tenant.id || !st.linkMemberSub) {
      return reply.redirect(`${LINK_RETURN_PATH}?linkError=1`)
    }

    // The subject comes from the state and the session must match it.
    const sid = req.cookies?.[SESSION_COOKIE]
    const sess = sid ? await readSession(app.valkey, sid) : null
    if (!sess || sess.tenantId !== tenant.id || sess.sub !== st.linkMemberSub) {
      return reply.redirect(`${LINK_RETURN_PATH}?linkError=1`)
    }

    const db = await acquireTenantDb(tenant)
    try {
      const conn = st.connectionId
        ? (await resolveLoginConnections(db, tenant)).find((c) => c.id === st.connectionId && (c.kind === 'oidc' || c.kind === 'platform'))
        : null
      const cfg = conn ? (conn.kind === 'platform' ? loadPlatformOidc() : await loadTenantOidcById(db, conn.id)) : null
      if (!conn || !cfg || (conn.kind === 'oidc') !== st.viaTenantOidc) {
        return reply.redirect(`${LINK_RETURN_PATH}?linkError=1`)
      }

      const currentUrl = `${req.protocol}://${req.headers.host}${req.url}`
      let claims
      try {
        claims = await exchangeCode(cfg, currentUrl, { state: req.query!.state!, nonce: st.nonce, codeVerifier: st.codeVerifier })
      } catch (e) {
        req.log.error({ err: e, tenantId: tenant.id }, 'auth/link-callback: OIDC code exchange failed')
        return reply.redirect(`${LINK_RETURN_PATH}?linkError=1`)
      }

      // Upstream subject from the verified exchange and member from the state. Nothing from the request.
      try {
        await linkMemberIdentity(db, tenant.id, conn.id, claims.sub, st.linkMemberSub, { send: true, device: coarseDevice(req.headers['user-agent']) })
      } catch (e) {
        if ((e as { code?: string }).code === 'identity_taken') {
          req.log.info({ tenantId: tenant.id }, 'auth/link-callback: refused — identity already linked to a different member')
          // Audit only, no webhook: a collision with another member's identity should not reach a
          // third-party endpoint.
          await db.tx((tx) => auditIfEntitled(tx, tenant, {
            actor: `user:${st.linkMemberSub}`, action: 'member.identity_link_refused', target: `member:${st.linkMemberSub}`,
          })).catch((err: unknown) => req.log.warn({ err }, 'identity-link-refused audit failed'))
          return reply.redirect(`${LINK_RETURN_PATH}?linkError=taken`)
        }
        throw e
      }
      await db.tx((tx) => auditIfEntitled(tx, tenant, {
        actor: `user:${st.linkMemberSub}`, action: 'member.identity_linked', target: `member:${st.linkMemberSub}`,
      })).catch((err: unknown) => req.log.warn({ err }, 'identity-linked audit failed'))
      return reply.redirect(`${LINK_RETURN_PATH}?linked=1`)
    } finally {
      await db.release()
    }
  })

  // The current member, for the SPA. isAdmin only drives menu visibility, and admin routes re-check
  // tenant#admin server-side.
  app.get('/auth/me', async (req) => {
    const { allowed } = await req.server.fga.check({
      user: `user:${req.user.sub}`,
      relation: 'admin',
      object: `tenant:${req.tenant.id}`,
    })
    // Peer-visible identity, never email. The user's own name and avatar override the OIDC values.
    const [m] = await req.db.sql<[{ display_name: string | null; display_name_override: string | null; picture_url: string | null; avatar_image_key: string | null; editor_keymap: string | null; deletion_due_at: Date | null; deactivated_at: Date | null }?]>`
      SELECT display_name, display_name_override, picture_url, avatar_image_key, editor_keymap, deletion_due_at, deactivated_at
      FROM members WHERE sub = ${req.user.sub} LIMIT 1`
    return {
      sub: req.user.sub,
      // The client builds collaboration room names from this.
      tenantId: req.tenant.id,
      groups: req.user.groups,
      isAdmin: Boolean(allowed),
      // Origin for links the client hands out (e.g. share links). Null without a verified custom
      // domain, in which case the client uses its own origin.
      canonicalOrigin: canonicalOriginOf(await tenantBaseUrl(req.db.sql, req.tenant)),
      displayName: m?.display_name_override ?? m?.display_name ?? null,
      picture: m?.avatar_image_key ? `/members/${encodeURIComponent(req.user.sub)}/avatar-image` : (m?.picture_url ?? null),
      editorKeymap: m?.editor_keymap === 'vim' ? 'vim' : 'default',
      // Set while the member's deletion request is pending. The app shows a "Keep my account" screen
      // and other routes return 403.
      deletionScheduledFor: m?.deletion_due_at ? m.deletion_due_at.toISOString() : null,
      // The plan has fewer seats than members and this seat is paused. The app shows only the way out.
      deactivated: m?.deactivated_at != null,
    }
  })

  // Exchange the cookie session for a short-lived collab WebSocket token. The token asserts identity
  // only, and collab checks per-document access in OpenFGA.
  const COLLAB_TOKEN_TTL = 300
  app.post('/auth/collab-token', async (req) => {
    const token = await mintMemberCollabToken(
      { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: COLLAB_TOKEN_TTL },
      { tenantId: req.tenant.id, sub: req.user.sub, groups: req.user.groups },
    )
    return { token, expiresInSeconds: COLLAB_TOKEN_TTL }
  })

  // Delete the server-side session too, so a resent sid no longer authenticates.
  app.post('/auth/logout', async (req, reply) => {
    const sid = req.cookies?.[SESSION_COOKIE]
    if (sid) await destroySession(app.valkey, sid)
    reply.clearCookie(SESSION_COOKIE, { path: '/' })
    return reply.code(204).send()
  })
}
