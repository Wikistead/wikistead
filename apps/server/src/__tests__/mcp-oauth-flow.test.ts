// Uses a minimal Fastify app: the full app's background workers hang teardown.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import cookie from '@fastify/cookie'
import formbody from '@fastify/formbody'
import IORedis from 'ioredis'
import { mcpOAuthFlowPlugin } from '../routes/mcp-oauth-flow.js'
import { LANGS, MCP_CONSENT_TEXT } from '@wikistead/i18n-shared'
import { escapeHtml } from '@wikistead/macro-render'
import { clientDisplayName } from '../routes/mcp-oauth-authorize.js'
import { renderConsentPage } from '../routes/mcp-consent-page.js'
import { peekPendingAuthorize, savePendingAuthorize } from '../auth/mcp-oauth-store.js'

const valkey = new IORedis(TEST_VALKEY_URL)
// Fake tenant db with one registered client whose name is an XSS attempt.
const XSS_NAME = '\u202E"><script>alert(1)</script>' // with a right-to-left override
// `canonicalOrigin` also queries `req.db` (custom_domains), so the stub dispatches on the query text.
let memberLocale: string | null = null
let uiLocale: string | null = null
let tenantLang: string | null = null
const fakeDb = {
  sql: async (strings: TemplateStringsArray) => {
    const query = strings.join('')
    if (query.includes('FROM members')) return memberLocale || uiLocale ? [{ locale: memberLocale, ui_locale: uiLocale }] : []
    if (query.includes('tenant_settings')) return tenantLang ? [{ default_lang: tenantLang }] : []
    if (query.includes('custom_domains')) return [] // no custom domain: canonicalOrigin falls back to Host
    return [{ client_id: 'mcp_x', redirect_uris: ['https://claude.ai/cb'], client_name: XSS_NAME }]
  },
}
let app: FastifyInstance
// With no custom domain, canonicalOrigin falls back to the request's Host, so the expected `iss` is
// 'http://localhost:80' whatever the public URL env vars say.

beforeAll(async () => {
  app = Fastify()
  await app.register(cookie)
  await app.register(formbody)
  ;(app as unknown as { valkey: IORedis }).valkey = valkey
  app.addHook('onRequest', async (req) => {
    ;(req as unknown as { tenant: unknown }).tenant = { id: 'tenant_dev' }
    ;(req as unknown as { db: unknown }).db = fakeDb
    // /complete and /consent are member routes: the browser is authenticated (here, the "victim").
    if (req.url.startsWith('/mcp/oauth/complete') || req.url.startsWith('/mcp/oauth/consent')) {
      ;(req as unknown as { user: unknown }).user = { sub: 'victim', groups: [] }
    }
  })
  await app.register(mcpOAuthFlowPlugin)
  await app.ready()
})
afterAll(async () => { await app.close(); await valkey.quit() })

const AUTHORIZE = '/mcp/oauth/authorize?client_id=mcp_x&redirect_uri=' + encodeURIComponent('https://claude.ai/cb') +
  '&response_type=code&code_challenge=chal123&code_challenge_method=S256&scope=read+write&state=st'

// Start a flow: returns the reqId (from the login returnTo) + the mcp_flow cookie value (the flow nonce).
async function startFlow() {
  const res = await app.inject({ method: 'GET', url: AUTHORIZE })
  expect(res.statusCode).toBe(302)
  const returnTo = decodeURIComponent(new URL('http://x' + res.headers.location).searchParams.get('returnTo')!)
  const reqId = new URL('http://x' + returnTo).searchParams.get('req')!
  const setCookie = String(res.headers['set-cookie'])
  expect(setCookie).toMatch(/mcp_flow=/)
  expect(setCookie).toMatch(/HttpOnly/i)
  expect(setCookie).toMatch(/SameSite=Lax/i)
  const nonce = /mcp_flow=([^;]+)/.exec(setCookie)![1]!
  return { reqId, nonce }
}

const postConsent = (fields: Record<string, string>, cookies?: Record<string, string>) =>
  app.inject({
    method: 'POST', url: '/mcp/oauth/consent',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(fields).toString(),
    ...(cookies ? { cookies } : {}),
  })

describe('MCP authorize→complete flow-binding', () => {
  it('a well-formed authorize redirects to login and sets an httpOnly SameSite=Lax flow cookie', async () => {
    const { reqId, nonce } = await startFlow()
    expect(reqId).toBeTruthy()
    expect(nonce).toBeTruthy()
  })

  it('/complete without the flow cookie is 400 (login CSRF)', async () => {
    const { reqId } = await startFlow()
    const res = await app.inject({ method: 'GET', url: `/mcp/oauth/complete?req=${reqId}` }) // no cookie
    expect(res.statusCode).toBe(400)
    expect(res.headers.location).toBeUndefined() // never redirected to the client → no code minted
  })

  it('/complete with a mismatched flow cookie is 400', async () => {
    const { reqId } = await startFlow()
    const res = await app.inject({ method: 'GET', url: `/mcp/oauth/complete?req=${reqId}`, cookies: { mcp_flow: 'wrong-nonce' } })
    expect(res.statusCode).toBe(400)
    expect(res.headers.location).toBeUndefined()
  })

  it('an unknown redirect_uri is a direct 400 (open-redirect defense): never a redirect', async () => {
    const bad = '/mcp/oauth/authorize?client_id=mcp_x&redirect_uri=' + encodeURIComponent('https://evil.com/cb') +
      '&response_type=code&code_challenge=c&code_challenge_method=S256&scope=read'
    const res = await app.inject({ method: 'GET', url: bad })
    expect(res.statusCode).toBe(400)
    expect(res.headers.location).toBeUndefined()
  })

  // Errors on a registered redirect_uri redirect back to it, with `iss`.
  it('an invalid-but-registered-redirect_uri request redirects with iss + the error', async () => {
    const bad = '/mcp/oauth/authorize?client_id=mcp_x&redirect_uri=' + encodeURIComponent('https://claude.ai/cb') +
      '&response_type=token&code_challenge=c&code_challenge_method=S256&scope=read&state=st'
    const res = await app.inject({ method: 'GET', url: bad })
    expect(res.statusCode).toBe(302)
    const loc = new URL(res.headers.location as string)
    expect(loc.origin + loc.pathname).toBe('https://claude.ai/cb')
    expect(loc.searchParams.get('error')).toBe('unsupported_response_type')
    expect(loc.searchParams.get('state')).toBe('st')
    expect(loc.searchParams.get('iss')).toBe('http://localhost:80')
  })
})

describe('MCP consent page (GET renders, mints nothing)', () => {
  it('a matching cookie renders consent without consuming the request', async () => {
    const { reqId, nonce } = await startFlow()
    const res = await app.inject({ method: 'GET', url: `/mcp/oauth/complete?req=${reqId}`, cookies: { mcp_flow: nonce } })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toMatch(/text\/html/)
    expect(res.headers.location).toBeUndefined() // login alone is not approval
    // non-destructive GET: the pending request survives the render
    expect(await peekPendingAuthorize(valkey, reqId)).not.toBeNull()
    // the flow cookie is not cleared by the GET (it must survive to the POST for the double-submit check)
    expect(String(res.headers['set-cookie'] ?? '')).not.toMatch(/mcp_flow=;/)
  })

  it('shows the requested scopes + the redirect host from the stored request (not query params)', async () => {
    const { reqId, nonce } = await startFlow()
    const res = await app.inject({ method: 'GET', url: `/mcp/oauth/complete?req=${reqId}&scope=admin`, cookies: { mcp_flow: nonce } })
    for (const line of [...MCP_CONSENT_TEXT.en.scopes.read, ...MCP_CONSENT_TEXT.en.scopes.write]) expect(res.body).toContain(line)
    expect(res.body).toContain('claude.ai')
    expect(res.body).not.toContain('admin') // tampered current-query scope is ignored
  })

  it('a <script> client_name renders escaped', async () => {
    const { reqId, nonce } = await startFlow()
    const res = await app.inject({ method: 'GET', url: `/mcp/oauth/complete?req=${reqId}`, cookies: { mcp_flow: nonce } })
    expect(res.body).not.toContain(XSS_NAME) // the raw string must not appear un-escaped
    expect(res.body).not.toContain('<script>alert(1)</script>')
    expect(res.body).not.toContain('"><script>')
    expect(res.body).not.toContain('\u202E')
    expect(res.body).toContain('&lt;script&gt;') // escaped text instead
  })

  it('the consent response refuses framing', async () => {
    const { reqId, nonce } = await startFlow()
    const res = await app.inject({ method: 'GET', url: `/mcp/oauth/complete?req=${reqId}`, cookies: { mcp_flow: nonce } })
    expect(res.headers['x-frame-options']).toBe('DENY')
    expect(String(res.headers['content-security-policy'])).toContain("frame-ancestors 'none'")
  })
})

describe('MCP consent approval (POST consumes once, mints/denies)', () => {
  it('approve consumes the pending, mints one code for the victim sub and redirects', async () => {
    const { reqId, nonce } = await startFlow()
    const res = await postConsent({ req: reqId, nonce, decision: 'approve' }, { mcp_flow: nonce })
    expect(res.statusCode).toBe(302)
    const loc = new URL(res.headers.location as string)
    expect(loc.origin + loc.pathname).toBe('https://claude.ai/cb')
    expect(loc.searchParams.get('code')).toBeTruthy()
    expect(loc.searchParams.get('state')).toBe('st')
    // iss (RFC 9207): the authorize-time origin. The host this POST arrived on is ignored.
    expect(loc.searchParams.get('iss')).toBe('http://localhost:80')
    // consumed: the pending is gone (a replayed approve below asserts the 400)
    expect(await peekPendingAuthorize(valkey, reqId)).toBeNull()
  })

  it('deny redirects with error=access_denied + the original state and mints no code', async () => {
    const { reqId, nonce } = await startFlow()
    const res = await postConsent({ req: reqId, nonce, decision: 'deny' }, { mcp_flow: nonce })
    expect(res.statusCode).toBe(302)
    const loc = new URL(res.headers.location as string)
    expect(loc.origin + loc.pathname).toBe('https://claude.ai/cb')
    expect(loc.searchParams.get('error')).toBe('access_denied')
    expect(loc.searchParams.get('state')).toBe('st')
    expect(loc.searchParams.get('code')).toBeNull()
    // iss (RFC 9207), same as the approve path.
    expect(loc.searchParams.get('iss')).toBe('http://localhost:80')
  })

  it('a POST without the flow cookie is 400', async () => {
    const { reqId, nonce } = await startFlow()
    const res = await postConsent({ req: reqId, nonce, decision: 'approve' }) // no cookie
    expect(res.statusCode).toBe(400)
    expect(res.headers.location).toBeUndefined()
  })

  it('a POST with a mismatched form nonce is 400', async () => {
    const { reqId, nonce } = await startFlow()
    const res = await postConsent({ req: reqId, nonce: 'forged', decision: 'approve' }, { mcp_flow: nonce })
    expect(res.statusCode).toBe(400)
    expect(res.headers.location).toBeUndefined()
  })

  it('a second approve is 400', async () => {
    const { reqId, nonce } = await startFlow()
    const first = await postConsent({ req: reqId, nonce, decision: 'approve' }, { mcp_flow: nonce })
    expect(first.statusCode).toBe(302)
    const second = await postConsent({ req: reqId, nonce, decision: 'approve' }, { mcp_flow: nonce })
    expect(second.statusCode).toBe(400)
    expect(second.headers.location).toBeUndefined()
  })

  it('a request started under another tenant is 400', async () => {
    // Save a pending directly, as if the flow started on another tenant's host.
    const reqId = 'test-cross-tenant-req'
    const nonce = 'test-cross-tenant-nonce'
    await savePendingAuthorize(valkey, reqId, {
      clientId: 'mcp_x', redirectUri: 'https://claude.ai/cb', codeChallenge: 'c',
      scopes: ['read'], state: 'st', tenantId: 'tenant_OTHER', flowNonce: nonce, iss: 'http://localhost',
    })
    const res = await postConsent({ req: reqId, nonce, decision: 'approve' }, { mcp_flow: nonce })
    expect(res.statusCode).toBe(400)
    expect(res.headers.location).toBeUndefined()
  })

  // `iss` comes from the stored request. The completing request is not consulted. The seeded value differs from this app's host.
  it('the redirected iss is the stored authorize-time value, never the completion host', async () => {
    const reqId = 'test-iss-breakcheck-req'
    const nonce = 'test-iss-breakcheck-nonce'
    await savePendingAuthorize(valkey, reqId, {
      clientId: 'mcp_x', redirectUri: 'https://claude.ai/cb', codeChallenge: 'c',
      scopes: ['read'], state: 'st', tenantId: 'tenant_dev', flowNonce: nonce,
      iss: 'https://custom-domain.example', // not this app's host
    })
    const res = await postConsent({ req: reqId, nonce, decision: 'approve' }, { mcp_flow: nonce })
    expect(res.statusCode).toBe(302)
    const loc = new URL(res.headers.location as string)
    expect(loc.searchParams.get('iss')).toBe('https://custom-domain.example')
    expect(loc.searchParams.get('iss')).not.toBe('http://localhost:80')
  })

  it('an unknown decision is 400 and consumes the request', async () => {
    const { reqId, nonce } = await startFlow()
    const res = await postConsent({ req: reqId, nonce, decision: 'maybe' }, { mcp_flow: nonce })
    expect(res.statusCode).toBe(400)
    expect(res.headers.location).toBeUndefined()
    expect(await peekPendingAuthorize(valkey, reqId)).toBeNull()
  })
})

// Every UI language gets the same protections.
describe('MCP consent page, translated', () => {
  const open = async () => {
    const { reqId, nonce } = await startFlow()
    return app.inject({ method: 'GET', url: `/mcp/oauth/complete?req=${reqId}`, cookies: { mcp_flow: nonce } })
  }
  const page = (over: Partial<Parameters<typeof renderConsentPage>[0]> = {}) => renderConsentPage({
    lang: 'en', product: 'Wikistead', clientName: 'Claude', redirectUri: 'https://claude.ai/cb', scopes: ['read', 'write'], reqId: 'r', nonce: 'n', ...over,
  })

  it("uses the display, mail, then workspace language, then English", async () => {
    try {
      uiLocale = 'fr'; memberLocale = 'ja'; tenantLang = 'de'
      expect((await open()).body, 'display language outranks mail language').toContain('<html lang="fr">')
      uiLocale = null
      expect((await open()).body).toContain('<html lang="ja">')
      memberLocale = null
      expect((await open()).body).toContain('<html lang="de">')
      tenantLang = null
      expect((await open()).body).toContain('<html lang="en">')
      // a workspace without a default does not override the display language
      uiLocale = 'ko'
      expect((await open()).body).toContain('<html lang="ko">')
    } finally { memberLocale = null; uiLocale = null; tenantLang = null }
  })

  it.each(LANGS)('%s refuses framing and caching and escapes the name', async (lang) => {
    memberLocale = lang
    try {
      const { reqId, nonce } = await startFlow()
      const res = await app.inject({ method: 'GET', url: `/mcp/oauth/complete?req=${reqId}`, cookies: { mcp_flow: nonce } })
      expect(res.headers['x-frame-options']).toBe('DENY')
      expect(res.headers['content-security-policy']).toBe("frame-ancestors 'none'")
      expect(res.headers['cache-control']).toBe('no-store')
      expect(res.body).toContain(`<html lang="${lang}">`)
      expect(res.body).not.toContain('<script')
      expect(res.body).toContain(`name="nonce" value="${nonce}"`)
      expect(res.body).toContain('action="/mcp/oauth/consent"')
      expect(res.body).toContain('name="decision" value="approve"')
      expect(res.body).toContain('name="decision" value="deny"')
      expect(res.body, 'every placeholder was filled').not.toMatch(/\{(name|product)\}/)
      for (const line of [...MCP_CONSENT_TEXT[lang].scopes.write, MCP_CONSENT_TEXT[lang].never]) expect(res.body).toContain(escapeHtml(line))
    } finally { memberLocale = null }
  })

  it('keeps a hostile name as text, with no markup, replacement pattern or second placeholder', () => {
    const html = page({ clientName: "<img src=x onerror=alert(1)>$&$1{product}" })
    expect(html).not.toContain('<img')
    expect(html).toContain('<h1>Connect <bdi>&lt;img src=x onerror=alert(1)&gt;$&amp;$1{product}</bdi>?</h1>')
  })

  it('a name cannot turn the text around it, or be empty', () => {
    expect(clientDisplayName('Claude\u202Eevil\u2069\n\u200Fx')).toBe('Claude evil x')
    expect(clientDisplayName('عربي')).toBe('عربي')
    for (const v of [null, '', ' \u202E ']) expect(clientDisplayName(v)).toBeNull()
  })

  it('warns only when the browser would be sent to this computer', () => {
    const warning = escapeHtml(MCP_CONSENT_TEXT.en.localWarning)
    for (const u of ['http://localhost:33418/cb', 'http://127.0.0.1:1/cb', 'http://[::1]:9/cb']) expect(page({ redirectUri: u }), u).toContain(warning)
    for (const u of ['https://claude.ai/cb', 'https://localhost.example/cb', 'https://127.example/cb']) expect(page({ redirectUri: u }), u).not.toContain(warning)
  })

  it('a read-only request is not described as able to write', () => {
    const html = page({ scopes: ['read'] })
    for (const line of [...MCP_CONSENT_TEXT.en.scopes.write, MCP_CONSENT_TEXT.en.never]) expect(html).not.toContain(escapeHtml(line))
  })
})
