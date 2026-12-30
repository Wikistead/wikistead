import Fastify from 'fastify'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import cors from '@fastify/cors'
import cookie from '@fastify/cookie'
import formbody from '@fastify/formbody'
import type { Tenant, ResourceRef, Capability } from '@wikistead/types'
import { resolveTenantFromHost, loadTenant } from './tenant.js'
import { acquireTenantDb } from './db/index.js'
import { connectionTimeouts, releaseRequestDb } from './request-db.js'
import { fullForMs, NoFreeConnectionError, pool } from './db/pool.js'
import { checkReadiness, type ReadinessPings } from './readiness.js'
import { FailureReporter } from './failure-reporter.js'
import { SearchHealth } from './search/health.js'
import { startStorage } from './storage/start.js'
import type { TenantDb } from './db/index.js'
import { fgaClient, isTenantMember, openAuthzScope, setAuthzRestriction, setAuthzApiKey, currentAuthzScope, registerAuthzDegradationSink } from '@wikistead/authz'
import { looksLikeGuestToken, verifyGuestToken } from '@wikistead/auth'
import { verifyApiKey } from './api-key-auth.js'
import { rewriteApiVersion, isApiV1, apiKeyExemptFromVersion } from './api-version.js'
import { instrumentRequests } from './metrics.js'
import { isNarrowedKey, getNarrowedKeyGate, captureError, pinoErrorCaptureHook, isSearchUnavailable } from '@wikistead/hooks'
import { resolveEntitlements } from '@wikistead/entitlements'
import { bumpRateBucket, API_RATE_LIMIT_WINDOW_S } from './rate-limit.js'
import { getAuthProviders, getSearchDriver, getEmailDriver, getCloudModules, type EmailDriver } from '@wikistead/hooks'
import { resolveEmailDriver } from './email/index.js'
import { emit, onDomainEvent, registerActorKeyResolver } from '@wikistead/events'
import { bridgeEventToOutbox } from './webhooks/bridge.js'
import { publishRevoke } from './collab-revoke.js'
import { LogicalSearchDriver } from './search/index.js'
import type { SearchDriver } from './search/index.js'
import { setDictInvalidatePublisher, DICT_CHANNEL_PREFIX } from './search/outbox.js'
import { LogicalStorageDriver } from './storage/index.js'
import type { StorageDriver } from './storage/index.js'
import IORedis from 'ioredis'
import { invalidateTitleDictCache } from './title-dict-cache.js'
import { invalidateTreeConfirmCache } from './tree-confirm-cache.js'
import { assertLoginCeilingValid, loginMethodCeiling } from './auth/login-methods.js'
import { readTenantUrlTemplate, TENANT_URL_TEMPLATE_ENV } from './auth/tenant-url-template.js'
import { loadPlatformOidc } from './auth/oidc.js'
import { SESSION_COOKIE, readSession, clearSessionDeletionPending } from './auth/session.js'
import { applySecurityHeaders } from './security-headers.js'
import { parseTrustProxy, type TrustProxySetting } from './trust-proxy.js'
import { assertSecretKey, assertNoPublishedSecretsInProduction } from './auth/secret-crypto.js'
import { assertBoolEnvFlagsValid } from './env-bool.js'
import { assertTenancyModeValid } from './tenancy-mode.js'
import { setupPlugin } from './routes/setup.js'
import { spacesPlugin } from './routes/spaces.js'
import { pagesPlugin } from './routes/pages.js'
import { templatesPlugin } from './routes/templates.js'
import { billingPlugin } from './routes/billing.js'
import { searchPlugin } from './routes/search.js'
import { relatedByMeaningPlugin } from './routes/related-by-meaning.js'
import { attachmentsPlugin } from './routes/attachments.js'
import { revisionsPlugin } from './routes/revisions.js'
import { revisionRetentionPlugin } from './routes/revision-retention.js'
import { publicPlugin } from './routes/public.js'
import { publicShellPlugin, publicRobotsPlugin } from './routes/public-shell.js'
import { publicCopyPlugin } from './routes/public-copy.js'
import { rolesPlugin } from './routes/roles.js'
import { apiKeysPlugin } from './routes/api-keys.js'
import { shareLinksPlugin } from './routes/share-links.js'
import { pinsPlugin } from './routes/pins.js'
import { notificationsPlugin } from './routes/notifications.js'
import { reviewQueuePlugin } from './routes/review-queue.js'
import { webhooksPlugin } from './routes/webhooks.js'
import { authPlugin, workspaceNotFound } from './routes/auth.js'
import { authLocalPlugin } from './routes/auth-local.js'
import { accountPlugin } from './routes/account.js'
import { secondFactorPlugin } from './routes/second-factor.js'
import { meConnectedAppsPlugin } from './routes/me-connected-apps.js'
import { meSessionsPlugin } from './routes/me-sessions.js'
import { membersPlugin } from './routes/members.js'
import { commentsPlugin } from './routes/comments.js'
import { exportPlugin } from './routes/export.js'
import { brandingPlugin } from './routes/branding.js'
import { abuseConfigPlugin } from './routes/abuse-config.js'
import { tenantOidcPlugin } from './routes/tenant-oidc.js'
import { adminLoginMethodsPlugin } from './routes/admin-login-methods.js'
import { adminConnectionsPlugin } from './routes/admin-connections.js'
import { buildInfo } from './build-info.js'
import { adminVersionPlugin } from './routes/admin-version.js'
import { adminSurfacesPlugin } from './routes/admin-surfaces.js'
import { orphanDraftsPlugin } from './routes/orphan-drafts.js'
import { customDomainsPlugin } from './routes/custom-domains.js'
import { mcpOAuthMetadataPlugin } from './routes/mcp-oauth-metadata.js'
import { mcpOAuthRegisterPlugin } from './routes/mcp-oauth-register.js'
import { mcpOAuthFlowPlugin } from './routes/mcp-oauth-flow.js'
import { mcpOAuthTokenPlugin } from './routes/mcp-oauth-token.js'
import { mcpPlugin } from './routes/mcp.js'
import { enrollmentPlugin } from './auth/enroll-domains.js'
import { aiPlugin } from './routes/ai.js'
import { adminAiProviderPlugin } from './routes/admin-ai-provider.js'
import { extensionsPlugin } from './routes/extensions.js'
import { aiTransformPlugin } from './routes/ai-transform.js'
import { aiAssistantPlugin } from './routes/ai-assistant.js'
import { registerRequestSpans, withSpan } from './telemetry/tracing.js'
import { workspaceRemovalPlugin, isFrozenWrite } from './routes/workspace-removal.js'
import { accountDeletionPlugin } from './routes/account-deletion.js'
import { dataExportPlugin } from './routes/data-export.js'
import { leaveWorkspacePlugin } from './routes/leave-workspace.js'
import { problem, problemFromLegacy, tooManyRequests, defaultProblemCode, isProblemCode } from './problem.js'
import { maskLogUrl, maskLogLine } from './log-url.js'
import { reportMemberActivity } from './activity/sink.js'
import { allowedDuringDeletionHold, allowedWhileSeatPaused } from './auth/member-hold.js'

// Routes that issue or revoke a credential, refused to narrowed keys. Keyed by "METHOD pattern" with
// the registered route pattern. The list must be complete on its own: the narrowed-key route table does
// not stand in for it.
const CREDENTIAL_MINTING_ROUTES = new Set([
  'POST /api-keys',
  'DELETE /api-keys/:id',
  'DELETE /admin/api-keys/:id',
  'POST /auth/collab-token',
  'POST /share-links',
  // These return share-link ids, and for a link without a password the id is the credential (it can be
  // exchanged for a guest token without authentication).
  'GET /pages/:pageId/share-links',
  'GET /spaces/:spaceId/share-links',
  'DELETE /share-links/:id',
])

// Routes no API key may reach, whatever its scope: removing the workspace, deleting or leaving an
// account and exporting personal data require a signed-in browser session.
const SESSION_ONLY_ROUTES = new Set([
  'GET /tenant/removal',
  'POST /tenant/removal',
  'DELETE /tenant/removal',
  'DELETE /tenant/removal/plan-notice',
  'GET /tenant/removal-notice',
  'GET /me/deletion',
  'POST /me/deletion',
  'POST /me/deletion/link',
  'DELETE /me/deletion',
  'POST /me/leave',
  'GET /me/data-export',
  'POST /me/data-export',
  'GET /me/data-export/download',
])

declare module 'fastify' {
  interface FastifyInstance {
    fga: typeof fgaClient
    searchDriver: SearchDriver
    storageDriver: StorageDriver
    email: EmailDriver
    valkey: IORedis
    searchHealth: SearchHealth
    readinessPings: ReadinessPings
  }
  interface FastifyRequest {
    tenant: Tenant
    db: TenantDb
    user: { sub: string; groups: string[] }
    // Set only on routes that declare `config: { guest }`, for share tokens. Separate from `user` so a
    // guest never reaches member-only routes. Authority comes from OpenFGA on each request.
    // `anonId` is a per-session pseudonym used for attribution only, never for authorization.
    guest?: { shareLinkId: string; resource: ResourceRef; capability: Capability; anonId?: string }
    // The API key's scope ceiling. 'read' allows only GET/HEAD.
    apiScope?: 'read' | 'write'
  }
  interface FastifyContextConfig {
    // Guests may use this route with a token of this capability. FGA still checks the share link.
    // Comment routes use 'view'. The FGA `comment` check then applies the space's setting.
    guest?: 'view' | 'edit'
    // Tenant resolved from the Host, no authentication. Return only intentionally public data.
    public?: boolean
    // The route sets its own `frame-ancestors` (the extension frame shell). Honoured only when its CSP
    // names frame-ancestors without a wildcard (security-headers.ts).
    ownFrameAncestors?: boolean
  }
}

// Builds the app without listening so tests can use app.inject. index.ts calls listen().
export interface BuildAppOpts {
  /** Where pino writes. Set only by tests. */
  logStream?: NodeJS.WritableStream
  /** Overrides `TRUST_PROXY`. Set only by tests. */
  trustProxy?: TrustProxySetting
}

export async function buildApp(opts: BuildAppOpts = {}): Promise<FastifyInstance> {
  // A login-method ceiling naming no valid method would lock everyone out, so fail at boot.
  assertLoginCeilingValid()

  // Some boolean flags are read per call, so a typo would otherwise surface as a 500 at request time.
  assertBoolEnvFlagsValid()

  // Fail at boot on an unreadable slug or a workspace-address template in single-tenant mode.
  const tenancy = assertTenancyModeValid()

  // A missing workspace-address template only closes self-serve workspace creation, so only warn and do not
  // refuse to boot. Single-workspace deployments have no self-serve creation.
  if (tenancy.kind === 'multi' && loginMethodCeiling().has('platform-oidc') && loadPlatformOidc()) {
    const address = readTenantUrlTemplate()
    if (!address.ok) {
      console.warn(
        `[signup] self-serve workspace creation is closed (${address.why}). ` +
        `Set ${TENANT_URL_TEMPLATE_ENV}=https://{slug}.example.com to open it. ` +
        `Signing in and existing workspaces are unaffected.`,
      )
    }
  }

  // Refuse to start without a valid OIDC secret key (auth/secret-crypto.ts).
  assertSecretKey()

  // Refuse to start production with a secret published in the repository's fixtures.
  assertNoPublishedSecretsInProduction()

  // Trusting every hop would let clients set `req.ip` through X-Forwarded-For and evade per-IP rate
  // limits. The default trusts no proxy. Operators list theirs in `TRUST_PROXY` (trust-proxy.ts).
  const trustProxy = opts.trustProxy ?? parseTrustProxy(process.env.TRUST_PROXY)
  // Request logs carry no client IP, port or User-Agent (privacy policy), and URLs are masked so share
  // link ids and query strings are not logged (log-url.ts).
  const logger = {
    ...(opts.logStream ? { stream: opts.logStream } : {}),
    serializers: {
      req: (req: { method?: string; url?: string; host?: string }) => ({ method: req.method, url: maskLogUrl(req.url), host: req.host }),
    },
    // Errors logged at error level are also reported.
    hooks: { streamWrite: maskLogLine, logMethod: pinoErrorCaptureHook },
  }
  const app = Fastify({ logger, trustProxy, rewriteUrl: rewriteApiVersion })

  // Request duration and count by route template, never by tenant. Must be added before plugins are
  // registered, or their contexts and the 404 handler miss the hook.
  instrumentRequests(app)

  // Opens the request span first so tenant resolution, DB, authz and handler run inside it.
  registerRequestSpans(app)

  releaseRequestDb(app)

  // Errors from the permission store name internal relations and object ids, so any such message is
  // replaced by a stable code and logged in full.
  app.setErrorHandler((err, req, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500
    // Search is down. Any route that needs it says so. SearchHealth reports the outage, not each request.
    if (isSearchUnavailable(err)) {
      app.searchHealth.workFailed(err)
      reply.header('Retry-After', '30')
      return problem(reply, 503, 'search_unavailable', 'search is unavailable right now; try again in a little while')
    }
    if (err instanceof NoFreeConnectionError) {
      connectionTimeouts.inc()
      req.log.warn({ err }, 'a request got no database connection')
      reply.header('Retry-After', '5')
      return problem(reply, 503, 'server_busy', 'the server is busy right now; try again in a few seconds')
    }
    // Report 5xx only, tagged with the route template and an opaque tenant id.
    if (status >= 500) captureError(err, { tenantId: (req as { tenant?: { id?: string } }).tenant?.id, route: req.routeOptions?.url })
    const speaksFga = /FGA API|openfga|tuple to be written|cannot delete a tuple|relation '[^']*' not found/i.test(String((err as Error | undefined)?.message ?? ''))
    // Log each error exactly once. Fastify logs through `reply.log`, so also using `req.log` here would
    // duplicate every 5xx.
    if (!speaksFga) {
      // Answer in problem+json, and write the log line Fastify's default error path would have.
      reply.code(status)
      if (reply.statusCode >= 500) reply.log.error({ req, res: reply, err }, (err as Error | undefined)?.message)
      else reply.log.info({ res: reply, err }, (err as Error | undefined)?.message)
      const headers = (err as { headers?: Record<string, string | number | string[] | undefined> }).headers
      if (headers) for (const [k, v] of Object.entries(headers)) if (v !== undefined) reply.header(k, v)
      const thrownCode = (err as { code?: unknown }).code
      // A fault nobody foresaw is described in the log only. Its text can quote a query, an address or a
      // file, and its code is the library's. One we threw on purpose names itself with a code of ours.
      const foreseen = status < 500 || ((err as { statusCode?: number }).statusCode !== undefined && isProblemCode(thrownCode))
      const message = foreseen ? String((err as Error | undefined)?.message ?? '') : 'something went wrong on the server'
      const code = foreseen && typeof thrownCode === 'string' && thrownCode !== '' ? thrownCode : defaultProblemCode(status)
      return problem(reply, status, code, message, { message })
    }
    req.log.error({ err }, 'the permission store refused a call; its text was withheld from the response')
    return problem(reply, status >= 500 ? status : 500, 'authz_store_error', 'the permission store refused this call', {
      statusCode: status >= 500 ? status : 500,
      message: 'the permission store refused this call',
    })
  })

  // Unknown routes answer in the same shape as other refusals.
  app.setNotFoundHandler((req, reply) => problem(reply, 404, 'not_found', `Route ${req.method}:${req.url.split('?')[0]} not found`))

  // CORS is same-origin only, never reflecting an arbitrary Origin. The `{ delegator }` form is needed for
  // per-request options (a bare function passed to `register` is treated differently by Fastify). The
  // host comes from `req.headers.host`, as in tenant resolution, because `req.hostname` can follow a
  // forged X-Forwarded-Host. Both schemes are allowed because development serves http.
  await app.register(cors, {
    delegator: (req: FastifyRequest, cb: (err: Error | null, opts: { origin: (origin: string | undefined, ocb: (err: Error | null, allow: boolean) => void) => void }) => void) => {
      const host = (req.headers.host ?? '').split(':')[0]
      const allowed = new Set([`https://${host}`, `http://${host}`])
      cb(null, {
        origin: (origin, ocb) => ocb(null, origin == null || allowed.has(origin)),
      })
    },
  })
  await app.register(cookie)
  // PATCH uses JSON Merge Patch (RFC 7396), parsed by Fastify's JSON parser.
  const parseJson = app.getDefaultJsonParser('error', 'error')
  app.addContentTypeParser('application/merge-patch+json', { parseAs: 'string' }, (req, body, done) => {
    if (body === '') return done(Object.assign(new Error('Body cannot be empty when content-type is set to \'application/merge-patch+json\''), { statusCode: 400 }), undefined)
    parseJson(req, body as string, done)
  })
  await app.register(formbody) // SAML ACS uses the form-urlencoded POST binding

  app.decorate('fga', fgaClient)

  // `filterAuthorized` denies ids the store could not answer for, which only shows as missing rows, so
  // log it.
  registerAuthzDegradationSink((d) => {
    app.log.warn(d, 'the permission store could not answer for some ids; they were reported as denied')
  })

  // The logical driver, unless registerSearchDriver (@wikistead/hooks) supplied another one.
  const searchDriver = getSearchDriver(new LogicalSearchDriver())
  app.decorate('searchDriver', searchDriver)
  // Neither search nor file storage is needed to serve and edit pages, so an outage of either at boot is
  // reported and retried in the background.
  const searchHealth = new SearchHealth(searchDriver, app.log)
  app.decorate('searchHealth', searchHealth)
  await searchHealth.start()

  const storageDriver = new LogicalStorageDriver()
  await startStorage(storageDriver, app.log)
  app.decorate('storageDriver', storageDriver)

  const valkey = new IORedis(process.env.VALKEY_URL ?? 'redis://localhost:6379')
  app.decorate('valkey', valkey)

  // After each reindex the outbox publishes wks:dict:<tenantId>, and the collab server tells clients to
  // drop the title from their dictionary. The dictionary endpoint remains authoritative.
  setDictInvalidatePublisher((tenantId, pageId) => {
    // Drop the server's cached dictionaries on the same signal.
    invalidateTitleDictCache(tenantId)
    invalidateTreeConfirmCache(tenantId)
    void valkey.publish(`${DICT_CHANNEL_PREFIX}${tenantId}`, JSON.stringify({ pageId })).catch(() => { /* liveness only */ })
  })

  // Disconnect guests when a share link is revoked. Revocation already deleted the FGA tuple, so this is a
  // best-effort fast path, and collab also re-authorizes periodically and on reconnect.
  onDomainEvent((e) => {
    if (e.type === 'share_link.revoked') {
      void publishRevoke(valkey, { tenantId: e.tenantId, shareLinkId: e.shareLinkId })
    }
  })

  // Every catalogued event goes to the webhook outbox through one subscriber, so emit sites need not
  // enqueue. The drain suppresses rows that would reveal private pages or drafts (webhooks/bridge.ts).
  onDomainEvent((e) => {
    void bridgeEventToOutbox(pool, e).catch((err) => {
      // The bus cannot retry, so log the lost event.
      app.log.error({ err, eventType: e.type, tenantId: e.tenantId }, 'webhook bridge could not enqueue a catalogued event')
    })
  })

  // Log metered-usage threshold crossings. Other subscribers are optional.
  onDomainEvent((e) => {
    if (e.type === 'usage.threshold_crossed') {
      app.log.warn(
        { tenantId: e.tenantId, resource: e.resource, threshold: e.threshold, period: e.period },
        'metered usage crossed an alert threshold (soft-cap approaching)',
      )
    }
  })

  // Uses SMTP when configured, otherwise a no-op.
  app.decorate('email', getEmailDriver(resolveEmailDriver((m) => app.log.info(m))))
  // Register email builders up front so the outbox drain can resolve them.
  await import('./email/mention-builder.js')
  await import('./email/digest.js')
  await import('./email/security-builder.js')
  await import('./email/scim-offboarding-builder.js')
  await import('./email/account-deletion-builder.js')
  await import('./email/data-export-builder.js')
  await import('./email/seat-overage-member-builder.js')
  await import('./email/seat-overage-admin-builder.js')
  await import('./email/seat-quantity-changed-admin-builder.js')
  await import('./email/invite-seat-charge-failed-admin-builder.js')
  await import('./email/invite-link-seat-full-admin-builder.js')
  await import('./email/invite-link-request-builders.js')
  await import('./email/webhook-disabled-admin-builder.js')
  await import('./email/plan-grant-builder.js')
  await import('./email/workspace-removal-builder.js')

  // Guest tokens use the collab signing secret and verifier, so HTTP and collab validate them alike.
  const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET! }

  // Liveness is static, so a dependency outage does not restart the pod. Readiness pings only what every
  // request needs: each pod shares these stores, so failing on an optional one would take the whole site down.
  // `deps.search` is the last background check and never changes the status. Only booleans are returned
  // (unauthenticated endpoint). The version is public.
  const STUCK_AFTER_MS = 30_000
  const readinessReporter = new FailureReporter(app.log)
  app.get('/healthz', async () => ({ ok: true, version: buildInfo().version }))
  app.decorate('readinessPings', {
    db: () => pool`SELECT 1`.then(() => undefined),
    // A full pool is normal under load. One that gives nothing back for this long serves nobody, and
    // another pod may. It counts as ready again with the first connection that returns.
    requests: async () => {
      if (fullForMs() >= STUCK_AFTER_MS) throw new Error('every request connection is in use and none comes back')
    },
    fga: () => fgaClient.readAuthorizationModels({ pageSize: 1 }).then(() => undefined),
    valkey: () => valkey.ping().then(() => undefined),
  })
  app.get('/readyz', async (_req, reply) => {
    const result = await checkReadiness(app.readinessPings, readinessReporter)
    if (!result.ok) reply.code(503)
    return { ok: result.ok, deps: { ...result.deps, search: searchHealth.up } }
  })

  // Security headers are set here and do not depend on a proxy. HSTS is sent only over HTTPS, and a
  // route's own Referrer-Policy and CSP take precedence (security-headers.ts).
  app.addHook('onSend', async (req, reply, payload) => {
    applySecurityHeaders(req, reply)
    // Default to no-store, since a response without Cache-Control may be cached heuristically. Routes
    // that set their own (public pages, branding, avatars) keep it.
    if (!reply.getHeader('cache-control')) reply.header('Cache-Control', 'no-store')
    return payload
  })

  // Open an empty authorization scope for the request and let authentication fill it in. Callback style,
  // because the context from an async hook or `enterWith` does not propagate to later hooks.
  registerActorKeyResolver(() => currentAuthzScope()?.apiKeyId)
  app.addHook('onRequest', (_req, _reply, done) => { openAuthzScope(done) })

  app.addHook('onRequest', async (req, reply) => {
    // Routes that need no auth here and resolve their own tenant if they need one.
    if (req.url === '/healthz' || req.url === '/readyz' ||
        req.url.startsWith('/public/') ||
        req.url.startsWith('/pub/') || // crawler HTML shell, resolves its own tenant and access
        req.url === '/robots.txt' || req.url === '/sitemap.xml' ||
        req.url.startsWith('/auth/login') || req.url.startsWith('/auth/callback') ||
        // Account linking resolves the session itself and requires the member who started the link
        // (CSRF defence).
        req.url.startsWith('/auth/link-callback') ||
        // First-run setup precedes any workspace. Exact paths.
        req.url.split('?', 1)[0] === '/setup' || req.url.split('?', 1)[0] === '/setup/status') return

    const { slug, domain } = resolveTenantFromHost(req.headers.host ?? '')
    const tenant = await loadTenant(slug, domain)
    if (!tenant) {
      await workspaceNotFound(reply)
      return
    }
    req.tenant = tenant
    // A workspace pending removal is read-only. Refusing writes here covers every route. `/auth/` and
    // the removal routes are exempt.
    if (tenant.removalRequestedAt && isFrozenWrite(req.method, req.url)) {
      await problem(reply, 423, 'workspace_removal_pending', 'this workspace is scheduled for removal')
      return
    }
    // No tenant id on the span, because traces are never labelled by tenant.
    req.db = await withSpan('db.acquire_tenant', {}, () => acquireTenantDb(tenant))

    // `config: { public: true }` routes (e.g. GET /branding) need only the tenant.
    if (req.routeOptions?.config?.public) return

    // Every branch below resolves a principal and returns from this function, so the membership check
    // after it applies to all of them, including any provider added later.
    // The sid of a session held on the account-deletion interstitial (see below the binding).
    let deletionHoldSid: string | null = null
    const resolvePrincipal = async (): Promise<void> => {
      // Browser members: host-only session cookie. No cookie falls through to Bearer. A cookie for
      // another tenant is rejected and cleared.
      const sid = req.cookies?.[SESSION_COOKIE]
      if (sid) {
        const sess = await readSession(sid, req.db.sql)
        if (sess && sess.tenantId === req.tenant.id) {
          req.user = { sub: sess.sub, groups: sess.groups }
          if (sess.deletionPending) deletionHoldSid = sid
          // Record activity (no-op unless a collector is registered).
          reportMemberActivity(req.tenant.id, sess.sub)
          return
        }
        reply.clearCookie(SESSION_COOKIE, { path: '/' })
        if (sess && sess.tenantId !== req.tenant.id) {
          emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'session', reason: 'tenant mismatch' })
          await problemFromLegacy(reply, 401, 'session tenant mismatch')
          return
        }
        // Expired or unknown session: fall through to Bearer.
      }

      const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')

      // Dev bypass, disabled in production.
      if (process.env.NODE_ENV !== 'production' && token === 'dev-token') {
        req.user = { sub: 'dev-user', groups: [] }
        emit({ type: 'auth.success', tenantId: req.tenant.id, actorId: 'dev-user', method: 'dev' })
        return
      }

      // Guest share token, accepted only on routes with `config: { guest }`. It sets `req.guest`, never
      // `req.user`. The handler re-checks authority in OpenFGA and binds it to the URL resource.
      if (looksLikeGuestToken(token)) {
        const need = req.routeOptions?.config?.guest
        const c = need ? await verifyGuestToken(guestCfg, token).catch(() => null) : null
        // Early capability check. FGA is the real gate.
        const capInsufficient = need === 'edit' && c?.capability !== 'edit'
        if (!need || !c || c.tenantId !== req.tenant.id || capInsufficient) {
          emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'guest', reason: 'guest token rejected' })
          await problemFromLegacy(reply, 401, 'unauthorized')
          return
        }
        req.guest = { shareLinkId: c.shareLinkId, resource: c.resource, capability: c.capability, anonId: c.anonId }
        emit({ type: 'auth.success', tenantId: req.tenant.id, actorId: `guest:${c.shareLinkId}`, method: 'guest' })
        return
      }

      // Registered auth providers first. A null result means not handled.
      for (const provider of getAuthProviders()) {
        const result = await provider.verify(token, req.tenant.id)
        if (result) {
          // Reject reserved external subjects with the same 401 as any bad token.
          const { externalSubViolation } = await import('./auth/reserved-subs.js')
          if (externalSubViolation(result.sub)) {
            emit({ type: 'auth.failed', tenantId: req.tenant.id, method: provider.name, reason: 'invalid token' })
            await problemFromLegacy(reply, 401, 'unauthorized')
            return
          }
          req.user = result
          emit({ type: 'auth.success', tenantId: req.tenant.id, actorId: result.sub, method: provider.name })
          return
        }
      }

      // Routed by token prefix, with no fallback between paths.
      if (token.startsWith('wks_')) {
        // API keys work only under `/api/v1`, because unversioned paths belong to the SPA. Refused before lookup,
        // so the answer does not reveal whether the key is real.
        if (!isApiV1(req) && !apiKeyExemptFromVersion(req.url.split('?', 1)[0]!)) {
          emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'apikey', reason: 'API key on an unversioned path' })
          await problem(reply, 401, 'api_version_required', 'API keys are accepted only under /api/v1; repeat this request with the /api/v1 prefix', { versionedPath: `/api/v1${req.url}` })
          return
        }
        const apiUser = await verifyApiKey(token, req.tenant.id)
        if (!apiUser) {
          emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'apikey', reason: 'invalid or revoked' })
          await problemFromLegacy(reply, 401, 'invalid or revoked API key')
          return
        }
        // Expired keys get the same 401 as unknown ones. A key whose owner is deactivated gets the same
        // 403 `member_deactivated` as sign-in, shown only to a holder of a valid key.
        if ('expired' in apiUser) {
          emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'apikey', reason: 'expired' })
          await problemFromLegacy(reply, 401, 'invalid or revoked API key')
          return
        }
        if (apiUser.deactivated) {
          emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'apikey', reason: 'owner deactivated' })
          await problem(reply, 403, 'member_deactivated', 'account deactivated by a plan change')
          return
        }
        // A narrowed key may never reach a credential-issuing route, because the new credential would
        // carry the owner's full rights. Otherwise the registered gate decides, and with no gate registered the
        // key is refused. `isNarrowedKey` covers every dimension. Testing only
        // `capabilities` would miss a key confined by space.
        //
        // Set the space confinement before the checks so refused requests carry it too. Space lookups go
        // through `req.db` (RLS needs the tenant on the connection, and `db.tx` could deadlock), and are
        // memoised per request. An unresolvable page is refused.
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
        // Refused to every kind of key.
        const routePattern = req.routeOptions?.url
        if (routePattern && SESSION_ONLY_ROUTES.has(`${req.method} ${routePattern}`)) {
          emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'apikey', reason: 'API key on a session-only route' })
          await problem(reply, 403, 'session_only', 'this action needs a signed-in browser session')
          return
        }
        if (isNarrowedKey(apiUser)) {
          const pattern = routePattern
          if (pattern && CREDENTIAL_MINTING_ROUTES.has(`${req.method} ${pattern}`)) {
            emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'apikey', reason: 'narrowed key on a credential-minting route' })
            await problem(reply, 403, 'narrowed_key', 'this API key may not issue credentials')
            return
          }
          const gate = getNarrowedKeyGate()
          if (!gate || !gate({
            capabilities: apiUser.capabilities, method: req.method, routePattern: pattern,
            spaces: apiUser.spaces ?? null,
            // Pass the model too: an empty v2 matrix means narrowed to nothing.
            permissionModel: apiUser.permissionModel, permissions: apiUser.permissions ?? null,
          })) {
            emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'apikey', reason: gate ? 'narrowed key outside its capabilities' : 'narrowed key with no gate registered' })
            await problem(reply, 403, 'narrowed_key', 'this API key is not permitted here')
            return
          }
        }
        // A 'read' key may only GET/HEAD (GET routes make no business writes). This only restricts, and FGA
        // still checks the owner's authority.
        if (apiUser.scope === 'read' && req.method !== 'GET' && req.method !== 'HEAD') {
          emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'apikey', reason: 'read-only key on a write' })
          await problem(reply, 403, 'api_key_read_only', 'read-only API key')
          return
        }
        // Checked per request so a plan downgrade also stops issued keys. The key is kept for a later
        // upgrade. Runs before the rate limit so an unentitled key gets 403 instead of 429.
        const ent = resolveEntitlements(req.tenant.plan)
        if (!ent.apiAccess) {
          emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'apikey', reason: 'api access not entitled' })
          await problem(reply, 403, 'api_not_entitled', 'API access is not available on this plan')
          return
        }
        // Per-key and per-tenant limits, resolved per request. Unlimited plans skip Valkey.
        const rl = ent.apiRateLimit
        if (rl.perKey !== Infinity || rl.perTenant !== Infinity) {
          const okKey = await bumpRateBucket(valkey, `apikey-rl:key:${apiUser.keyId}`, rl.perKey, API_RATE_LIMIT_WINDOW_S)
          const okTenant = await bumpRateBucket(valkey, `apikey-rl:tenant:${req.tenant.id}`, rl.perTenant, API_RATE_LIMIT_WINDOW_S)
          if (!okKey || !okTenant) {
            emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'apikey', reason: 'rate limited' })
            await tooManyRequests(reply, { code: 'rate_limited', retryAfterS: API_RATE_LIMIT_WINDOW_S, detail: 'rate limit exceeded' })
            return
          }
        }
        req.user = { sub: apiUser.sub, groups: [] }
        req.apiScope = apiUser.scope
        // The audit ledger records the key itself.
        setAuthzApiKey(apiUser.keyId)
        emit({ type: 'auth.success', tenantId: req.tenant.id, actorId: apiUser.sub, method: 'apikey' })
        return
      }

      // Nothing else is a credential, a token from an identity provider included.
      emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'bearer', reason: 'token not accepted' })
      await problemFromLegacy(reply, 401, 'unauthorized')
    }
    await resolvePrincipal()
    if (reply.sent || !req.user) return

    // ── The tenant binding ─────────────────────────────────────────────────────
    // Membership is checked on every request for every principal. A login-time check is not enough:
    // under a shared IdP, a member of another tenant could otherwise use `user:*` grants here.
    if (!(await isTenantMember(fgaClient, req.user.sub, req.tenant.id))) {
      // A distinct audit reason, but the same response body, so membership of other tenants is not
      // revealed. The subject is omitted because this event reaches the tenant's webhooks.
      emit({ type: 'auth.failed', tenantId: req.tenant.id, method: 'membership', reason: 'not a member of this tenant' })
      await problemFromLegacy(reply, 401, 'unauthorized')
      return
    }

    // ── Held members ───────────────────────────────────────────────────────────
    // A pending deletion of their own account, or a seat paused by the plan, limits a member to the
    // routes of the screen that explains it. Neither changes OpenFGA, so both are read from the member
    // row on every request, whatever the credential. The session is kept, so access returns by itself
    // when the hold ends. No row is not a hold: membership through a group is valid without one.
    const [m] = await req.db.sql<[{ deactivated_at: Date | null; deletion_requested_at: Date | null }?]>`
      SELECT deactivated_at, deletion_requested_at FROM members WHERE sub = ${req.user.sub}`
    if (deletionHoldSid && !m?.deletion_requested_at) await clearSessionDeletionPending(deletionHoldSid, req.db.sql)
    if (m?.deletion_requested_at && !allowedDuringDeletionHold(req.method, req.url)) {
      await problem(reply, 403, 'account_deletion_scheduled', 'your account is scheduled for deletion; keep it or sign out')
      return
    }
    if (m?.deactivated_at && !allowedWhileSeatPaused(req.method, req.url)) {
      await problem(reply, 403, 'member_deactivated', 'account deactivated by a plan change')
      return
    }
  })

  await app.register(authPlugin)
  await app.register(authLocalPlugin)
  await app.register(accountPlugin)
  await app.register(secondFactorPlugin)
  await app.register(meSessionsPlugin)
  await app.register(meConnectedAppsPlugin)
  await app.register(setupPlugin)
  await app.register(membersPlugin)
  await app.register((await import('./routes/invite-links.js')).inviteLinksPlugin)
  await app.register(commentsPlugin)
  await app.register((await import('./routes/email-unsubscribe.js')).emailUnsubscribePlugin)
  await app.register(exportPlugin)
  await app.register(brandingPlugin)
  await app.register(abuseConfigPlugin)
  await app.register(workspaceRemovalPlugin)
  await app.register(accountDeletionPlugin)
  await app.register(dataExportPlugin)
  await app.register(leaveWorkspacePlugin)
  await app.register(tenantOidcPlugin)
  await app.register(adminLoginMethodsPlugin)
  await app.register(adminConnectionsPlugin)
  await app.register(adminVersionPlugin)
  await app.register(adminSurfacesPlugin)
  await app.register(orphanDraftsPlugin)
  await app.register(webhooksPlugin)
  await app.register(customDomainsPlugin)
  await app.register(mcpOAuthMetadataPlugin)
  await app.register(mcpOAuthRegisterPlugin)
  await app.register(mcpOAuthFlowPlugin)
  await app.register(mcpOAuthTokenPlugin)
  await app.register(mcpPlugin)
  await app.register(enrollmentPlugin)
  await app.register(aiPlugin)
  await app.register(adminAiProviderPlugin)
  await app.register(extensionsPlugin)
  await app.register(aiTransformPlugin)
  await app.register(aiAssistantPlugin)
  await app.register(spacesPlugin)
  await app.register(pagesPlugin)
  await app.register(relatedByMeaningPlugin)
  await app.register(templatesPlugin)
  await app.register(billingPlugin)
  await app.register(searchPlugin)
  await app.register(attachmentsPlugin)
  await app.register(revisionsPlugin)
  await app.register(revisionRetentionPlugin)
  await app.register(publicPlugin)
  await app.register(publicShellPlugin) // /pub HTML shell (no-op unless PUBLIC_SHELL_INDEX is set)
  await app.register(publicRobotsPlugin)
  await app.register(publicCopyPlugin)
  await app.register(rolesPlugin)
  await app.register(apiKeysPlugin)
  await app.register(shareLinksPlugin)
  await app.register(pinsPlugin) // member-only
  await app.register(notificationsPlugin) // member-only
  await app.register(reviewQueuePlugin) // member-only

  // Routes handed to registerCloudModules before buildApp mount here. By default there are none.
  await getCloudModules()?.(app)

  app.get('/', async (req) => ({ service: 'server', tenant: req.tenant?.slug }))

  return app
}
