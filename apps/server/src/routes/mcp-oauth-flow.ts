import type { FastifyInstance, FastifyRequest } from 'fastify'
import { randomBytes } from 'node:crypto'
import { productName } from '../product-name.js'
import { isHttpsRequest } from '../auth/request-protocol.js'
import {
  savePendingAuthorize, consumePendingAuthorize, peekPendingAuthorize, saveAuthCode, redirectWithParams,
} from '../auth/mcp-oauth-store.js'
import { resolveClient, clientDisplayName, validateAuthorizeRequest, AuthorizeDirectError, AuthorizeRedirectError } from './mcp-oauth-authorize.js'
import { canonicalOrigin } from './mcp-oauth-metadata.js'
import { canonicalRedirectTarget, redirectToCanonicalHost } from '../tenant-canonical-redirect.js'
import { tenantBaseUrl } from '../email/base-url.js'
import { resolvePageLocale } from '../locale.js'
import { readSession, SESSION_COOKIE, tenantMailLang } from '../auth/session.js'
import { resolveLoginConnections } from '../auth/login-methods.js'
import { renderConsentPage } from './mcp-consent-page.js'

// MCP OAuth authorization-code flow. Login is the app's own member sign-in, and /token mints the access
// token and verifies PKCE (RFC 7636).
//   GET  /mcp/oauth/authorize  validate, store the request in Valkey, send the browser to sign in
//   GET  /mcp/oauth/complete   render the consent page (login alone is never approval)
//   POST /mcp/oauth/consent    consume the request and redirect with a one-time code or access_denied

const randomToken = () => randomBytes(32).toString('base64url')

// Flow-binding cookie against login CSRF and code injection. SameSite=Lax lets it follow the top-level
// redirect chain through sign-in but not cross-site sub-requests. Lifetime matches the pending TTL.
const FLOW_COOKIE = 'mcp_flow'
// `secure` follows the request protocol so the flow still works on self-hosted installs without TLS.
const flowCookieOptions = (req: Pick<FastifyRequest, 'headers' | 'protocol'>) =>
  ({ httpOnly: true, secure: isHttpsRequest(req), sameSite: 'lax' as const, path: '/', maxAge: 600 })

// The browser-facing GET routes redirect to the tenant's canonical host, as /auth/login does. Otherwise
// the flow cookie could be set on the slug host and then be missing after login moves the browser to the
// custom domain. Non-GET requests are never redirected.
async function redirectToCanonicalHostForFlow(
  req: FastifyRequest & { db: { sql: Parameters<typeof tenantBaseUrl>[0] }; tenant: Parameters<typeof tenantBaseUrl>[1] },
  reply: Parameters<typeof redirectToCanonicalHost>[0],
): Promise<boolean> {
  const address = await tenantBaseUrl(req.db.sql, req.tenant)
  return redirectToCanonicalHost(reply, canonicalRedirectTarget(address, req.headers.host ?? '', req.url, req.method))
}

const completePath = (reqId: string) => `/mcp/oauth/complete?req=${encodeURIComponent(reqId)}`
const signInScreen = (returnTo: string) => `/login?returnTo=${encodeURIComponent(returnTo)}`

// Where authorize sends the browser. A live member session goes straight to consent. A single external
// provider is started directly, and anything else is for the sign-in screen to offer.
async function signInTarget(req: FastifyRequest, returnTo: string): Promise<string> {
  const sid = req.cookies?.[SESSION_COOKIE]
  const live = sid ? await readSession(sid, req.db.sql) : null
  if (live && live.tenantId === req.tenant.id) return returnTo
  const ways = await resolveLoginConnections(req.db, req.tenant)
  if (ways.length === 1 && (ways[0]!.kind === 'oidc' || ways[0]!.kind === 'platform')) {
    return `/auth/login?returnTo=${encodeURIComponent(returnTo)}`
  }
  return signInScreen(returnTo)
}

interface AuthorizeQuery {
  client_id?: string; redirect_uri?: string; response_type?: string
  code_challenge?: string; code_challenge_method?: string; scope?: string; state?: string
}

export async function mcpOAuthFlowPlugin(app: FastifyInstance) {
  // Public: the user is not logged in yet. The tenant is resolved from Host (unknown Host → 404).
  app.get<{ Querystring: AuthorizeQuery }>('/mcp/oauth/authorize', { config: { public: true } }, async (req, reply) => {
    // Redirect before any state or cookie is created.
    if (await redirectToCanonicalHostForFlow(req, reply)) return
    const q = req.query
    const client = await resolveClient(req.db, q.client_id ?? '')
    let validated
    try {
      validated = validateAuthorizeRequest(client, {
        clientId: q.client_id, redirectUri: q.redirect_uri, responseType: q.response_type,
        codeChallenge: q.code_challenge, codeChallengeMethod: q.code_challenge_method, scope: q.scope, state: q.state,
      })
    } catch (e) {
      if (e instanceof AuthorizeDirectError) {
        // Unknown client or unregistered redirect_uri: never redirect (open-redirect defense).
        return reply.code(400).type('text/plain').send(`invalid authorization request: ${e.code}`)
      }
      if (e instanceof AuthorizeRedirectError) {
        // redirect_uri is registered, so the error can be sent back to it. `iss` (RFC 9207) must match
        // the `issuer` in the discovery metadata, which is always the canonical origin, whatever the request Host.
        return reply.redirect(redirectWithParams(e.redirectUri, { error: e.code, error_description: e.message, state: e.state, iss: await canonicalOrigin(req) }))
      }
      throw e
    }
    // The flow nonce is stored with the pending request and set as a cookie, so /complete can require
    // the same browser that started the flow.
    const reqId = randomToken()
    const flowNonce = randomToken()
    // `iss` is captured at authorize time, and RFC 9207 compares against that value.
    await savePendingAuthorize(app.valkey, reqId, {
      clientId: validated.client.clientId, redirectUri: validated.redirectUri, codeChallenge: validated.codeChallenge,
      scopes: validated.scopes, state: validated.state, tenantId: req.tenant.id, flowNonce, iss: await canonicalOrigin(req),
    })
    reply.setCookie(FLOW_COOKIE, flowNonce, flowCookieOptions(req))
    return reply.redirect(await signInTarget(req, completePath(reqId)))
  })

  // Member route. Peeks the pending request (only the POST consumes it) and mints nothing. The flow
  // cookie is kept for the POST's double-submit check.
  app.get<{ Querystring: { req?: string } }>('/mcp/oauth/complete', {
    // A person opens this address, so a session that ran out leads to sign-in and back, not to JSON.
    onSend: async (req, reply, payload) => {
      if (reply.statusCode !== 401) return payload
      reply.code(302).header('location', signInScreen(completePath((req.query as { req?: string }).req ?? '')))
      reply.removeHeader('content-type')
      reply.removeHeader('content-length')
      return ''
    },
  }, async (req, reply) => {
    if (await redirectToCanonicalHostForFlow(req, reply)) return
    const reqId = req.query?.req ?? ''
    const pending = await peekPendingAuthorize(app.valkey, reqId)
    // No trusted redirect target yet, so a plain 400.
    if (!pending) return reply.code(400).type('text/plain').send('authorization request expired or already used')
    // A victim lured to /complete?req=<attacker's reqId> has no matching cookie, so no consent page is shown.
    if (!req.cookies?.[FLOW_COOKIE] || req.cookies[FLOW_COOKIE] !== pending.flowNonce) {
      return reply.code(400).type('text/plain').send('authorization flow not started in this browser')
    }
    // No cross-tenant codes.
    if (pending.tenantId !== req.tenant.id) return reply.code(400).type('text/plain').send('tenant mismatch')
    // Display data comes from the stored request and client registration, never query params. client_name
    // is untrusted DCR text, and mcp-consent-page.ts escapes it.
    const client = await resolveClient(req.db, pending.clientId)
    const [member] = await req.db.sql<{ locale: string | null; ui_locale: string | null }[]>`SELECT locale, ui_locale FROM members WHERE sub = ${req.user.sub} LIMIT 1`
    // Block framing: the double-submit token does not stop clickjacking.
    reply.header('X-Frame-Options', 'DENY')
    reply.header('Content-Security-Policy', "frame-ancestors 'none'")
    reply.header('Cache-Control', 'no-store')
    return reply.type('text/html').send(renderConsentPage({
      // UI language, then mail language, then the workspace default
      lang: resolvePageLocale(member?.ui_locale ?? null, member?.locale ?? null, await tenantMailLang(req.db)),
      product: productName(), clientName: clientDisplayName(client?.clientName) ?? pending.clientId,
      redirectUri: pending.redirectUri, scopes: pending.scopes, reqId, nonce: pending.flowNonce,
    }))
  })

  // Member route. Re-runs the GET's checks plus the double-submit check (cookie, form nonce and stored
  // nonce must match), consumes the pending request atomically (GETDEL, so no replay), then mints the code.
  app.post<{ Body: { req?: string; nonce?: string; decision?: string } }>('/mcp/oauth/consent', async (req, reply) => {
    const pending = await consumePendingAuthorize(app.valkey, req.body?.req ?? '')
    reply.clearCookie(FLOW_COOKIE, { path: '/' }) // one-shot: the flow ends here, approve or deny
    if (!pending) return reply.code(400).type('text/plain').send('authorization request expired or already used')
    // A cross-site form post has no cookie (SameSite=Lax), and a leaked reqId alone has neither value.
    const cookieNonce = req.cookies?.[FLOW_COOKIE]
    if (!cookieNonce || cookieNonce !== pending.flowNonce || req.body?.nonce !== pending.flowNonce) {
      return reply.code(400).type('text/plain').send('authorization flow not started in this browser')
    }
    if (pending.tenantId !== req.tenant.id) return reply.code(400).type('text/plain').send('tenant mismatch')

    if (req.body?.decision === 'deny') {
      // RFC 6749 §4.1.2.1. redirect_uri and iss come from the stored request.
      return reply.redirect(redirectWithParams(pending.redirectUri, { error: 'access_denied', state: pending.state, iss: pending.iss }))
    }
    if (req.body?.decision !== 'approve') return reply.code(400).type('text/plain').send('invalid consent decision')

    const code = randomToken()
    await saveAuthCode(app.valkey, code, {
      sub: req.user.sub, tenantId: pending.tenantId, clientId: pending.clientId,
      redirectUri: pending.redirectUri, codeChallenge: pending.codeChallenge, scopes: pending.scopes,
      groups: req.user.groups ?? [], // the logged-in member's groups → carried into the token
    })
    // redirect_uri and iss come from the stored request.
    return reply.redirect(redirectWithParams(pending.redirectUri, { code, state: pending.state, iss: pending.iss }))
  })
}
