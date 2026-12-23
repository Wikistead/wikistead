// Browser navigation redirects to the custom domain. API, MCP and collab calls stay live on both hosts.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage } from '../routes/pages.js'
import { verifyCustomDomain } from '../routes/custom-domains.js'
import { CANONICAL_REDIRECT_MAX_AGE_SECONDS } from '../tenant-canonical-redirect.js'
import { buildApp } from '../app.js'
import { establishMemberSession, SESSION_COOKIE } from '../auth/session.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const FIXTURE = `<!doctype html><html><head><meta charset="utf-8"><script type="module" src="/assets/main-TEST.js"></script></head><body><div id="root"></div></body></html>`

const STAMP = Date.now().toString(36)
const DOMAIN = `wiki-canon-${STAMP}.example`
const TOKEN = `tok-canon-${STAMP}`
const resolveTxt = async () => [[TOKEN]]

let app: FastifyInstance
let pt: PrivateTenant
let db: TenantDb
let spaceId: string
let pageId: string
const grants: { user: string; relation: string; object: string }[] = []
let SLUG_HOST: string

// A custom domain uses the deployment's scheme. These tests set an https base URL and restore the
// environment's afterwards.
let savedPublicBase: string | undefined
let savedTemplate: string | undefined

beforeAll(async () => {
  savedPublicBase = process.env.WKS_PUBLIC_BASE_URL
  savedTemplate = process.env.WKS_TENANT_URL_TEMPLATE
  process.env.WKS_PUBLIC_BASE_URL = 'https://wikistead.example.test'
  delete process.env.WKS_TENANT_URL_TEMPLATE
  const dir = mkdtempSync(join(tmpdir(), 'canonredir-'))
  const indexPath = join(dir, 'index.html')
  writeFileSync(indexPath, FIXTURE)
  process.env.PUBLIC_SHELL_INDEX = indexPath

  pt = await privateTenant(admin, 'tcanonredir')
  SLUG_HOST = `${pt.slug}.localhost`
  db = await acquireTenantDb(asTenant(pt.id))
  await admin`INSERT INTO tenant_settings (tenant_id, public_enabled) VALUES (${pt.id}, TRUE) ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = TRUE`
  spaceId = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: 'dev-user', plan: 'business', name: 'canonredir' })).id
  const p = await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user', title: 'Canon redirect' })
  pageId = p.id
  await admin`UPDATE pages SET published_md = 'body', published_at = now() WHERE id = ${pageId}`
  grants.push({ user: 'user:*', relation: 'view_base', object: `page:${pageId}` })
  await writeTuples(fgaClient, grants)

  await admin`DELETE FROM custom_domains WHERE domain = ${DOMAIN}`.catch(() => {})
  await admin`INSERT INTO custom_domains (tenant_id, domain, verification_token, status)
              VALUES (${pt.id}, ${DOMAIN}, ${TOKEN}, 'pending')`
  await verifyCustomDomain(db, { tenantId: pt.id, domain: DOMAIN }, { resolveTxt })

  app = await buildApp()
  await app.ready()
}, 180_000)

afterAll(async () => {
  if (savedPublicBase === undefined) delete process.env.WKS_PUBLIC_BASE_URL; else process.env.WKS_PUBLIC_BASE_URL = savedPublicBase
  if (savedTemplate === undefined) delete process.env.WKS_TENANT_URL_TEMPLATE; else process.env.WKS_TENANT_URL_TEMPLATE = savedTemplate
  delete process.env.PUBLIC_SHELL_INDEX
  await app?.close()
  await deleteTuples(fgaClient, grants).catch(() => {})
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await admin`DELETE FROM custom_domains WHERE domain = ${DOMAIN}`.catch(() => {})
  await admin`UPDATE tenants SET custom_domain = NULL WHERE id = ${pt.id}`.catch(() => {})
  await admin`DELETE FROM tenant_settings WHERE tenant_id = ${pt.id}`.catch(() => {})
  await pt.dispose()
  await db.release()
  await pool.end()
  await admin.end()
}, 120_000)

describe('browser navigation redirects to the custom domain', () => {
  it('/pub/:pageId on the slug host redirects to the custom domain, preserving the path', async () => {
    const res = await app.inject({ method: 'GET', url: `/pub/${pageId}`, headers: { host: SLUG_HOST } })
    expect(res.statusCode).toBe(301)
    expect(res.headers.location).toBe(`https://${DOMAIN}/pub/${pageId}`)
    expect(res.headers['cache-control']).toBe(`max-age=${CANONICAL_REDIRECT_MAX_AGE_SECONDS}`)
  })

  it('serves /pub/:pageId on the custom domain without a redirect', async () => {
    const res = await app.inject({ method: 'GET', url: `/pub/${pageId}`, headers: { host: DOMAIN } })
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain(`<link rel="canonical" href="https://${DOMAIN}/pub/${pageId}">`)
  })

  it('redirects on the slug host before rendering the page', async () => {
    const res = await app.inject({ method: 'GET', url: `/pub/${pageId}`, headers: { host: SLUG_HOST } })
    expect(res.body).not.toContain('<title>')
  })

  it('robots.txt on the slug host redirects to the custom domain', async () => {
    const res = await app.inject({ method: 'GET', url: '/robots.txt', headers: { host: SLUG_HOST } })
    expect(res.statusCode).toBe(301)
    expect(res.headers.location).toBe(`https://${DOMAIN}/robots.txt`)
  })

  it('serves sitemap.xml with canonical URLs on the custom domain', async () => {
    const res = await app.inject({ method: 'GET', url: '/sitemap.xml', headers: { host: DOMAIN } })
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain(`<loc>https://${DOMAIN}/pub/${pageId}</loc>`)
    expect(res.body).not.toContain(SLUG_HOST)
  })

  it('sitemap.xml on the slug host redirects to the custom domain', async () => {
    const res = await app.inject({ method: 'GET', url: '/sitemap.xml', headers: { host: SLUG_HOST } })
    expect(res.statusCode).toBe(301)
    expect(res.headers.location).toBe(`https://${DOMAIN}/sitemap.xml`)
  })

  it('/auth/login on the slug host redirects to the custom domain, preserving the query string', async () => {
    const res = await app.inject({ method: 'GET', url: '/auth/login?returnTo=%2Fabc', headers: { host: SLUG_HOST } })
    expect(res.statusCode).toBe(301)
    expect(res.headers.location).toBe(`https://${DOMAIN}/auth/login?returnTo=%2Fabc`)
  })
})

describe('redirect caching', () => {
  it('sends every 301 with a bounded max-age', async () => {
    const routes = ['/pub/' + pageId, '/robots.txt', '/sitemap.xml', '/auth/login']
    for (const url of routes) {
      const res = await app.inject({ method: 'GET', url, headers: { host: SLUG_HOST } })
      expect(res.statusCode, `${url}: ${res.statusCode}`).toBe(301)
      // An unbounded 301 would strand visitors after the liveness sweep demotes the domain.
      expect(res.headers['cache-control'], `${url} must bound its cache lifetime`).toBeTruthy()
      expect(res.headers['cache-control'], `${url} must bound its cache lifetime`).toMatch(/max-age=\d+/)
    }
  })
})

describe('API and MCP on the slug host', () => {
  it('does not redirect /auth/me on the slug host', async () => {
    const res = await app.inject({ method: 'GET', url: '/auth/me', headers: { host: SLUG_HOST } })
    expect(res.statusCode, 'API calls are not redirected').not.toBe(301)
  })

  it('serves MCP OAuth discovery on the slug host', async () => {
    const res = await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server', headers: { host: SLUG_HOST } })
    expect(res.statusCode).toBe(200)
  })

  it('names the custom domain as issuer on both hosts', async () => {
    const onSlug = await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server', headers: { host: SLUG_HOST } })
    const onDomain = await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server', headers: { host: DOMAIN } })
    const issuerFromSlug = (onSlug.json() as { issuer: string }).issuer
    const issuerFromDomain = (onDomain.json() as { issuer: string }).issuer
    expect(issuerFromSlug).toBe(`https://${DOMAIN}`)
    expect(issuerFromSlug, 'one issuer per tenant').toBe(issuerFromDomain)
  })

  it('names the canonical origin in protected-resource metadata', async () => {
    const res = await app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource', headers: { host: SLUG_HOST } })
    const body = res.json() as { resource: string; authorization_servers: string[] }
    expect(body.resource).toBe(`https://${DOMAIN}/mcp`)
    expect(body.authorization_servers).toEqual([`https://${DOMAIN}`])
  })
})

describe('a tenant with no custom domain', () => {
  let bare: PrivateTenant
  beforeAll(async () => {
    bare = await privateTenant(admin, 'tcanonbare')
  }, 60_000)
  afterAll(async () => {
    await bare.dispose()
  }, 60_000)

  it('serves robots.txt on its slug host without a redirect', async () => {
    // Only a `custom_domain` base URL is compared against the request Host.
    const res = await app.inject({ method: 'GET', url: '/robots.txt', headers: { host: `${bare.slug}.localhost` } })
    expect(res.statusCode).toBe(200)
    expect(res.headers.location).toBeUndefined()
  })
})


// establishMemberSession requires an FGA tenant member tuple.
async function signIn(tenantDb: TenantDb, tenantId: string, sub: string): Promise<string> {
  const tuple = { user: `user:${sub}`, relation: 'member', object: `tenant:${tenantId}` }
  grants.push(tuple)
  await writeTuples(fgaClient, [tuple])
  return establishMemberSession({ db: tenantDb, fga: fgaClient, valkey: app.valkey }, { id: tenantId, plan: 'business', seatQuantity: null }, { sub, email: `${sub}@x.test` })
}

describe('MCP OAuth browser pages redirect to the custom domain', () => {
  const QUERY = 'client_id=mcp_x&redirect_uri=' + encodeURIComponent('https://claude.ai/cb') + '&response_type=code&state=s1&code_challenge=abc&code_challenge_method=S256'

  it('redirects /mcp/oauth/authorize with its query and sets no flow cookie', async () => {
    const res = await app.inject({ method: 'GET', url: `/mcp/oauth/authorize?${QUERY}`, headers: { host: SLUG_HOST } })
    expect(res.statusCode).toBe(301)
    expect(res.headers.location).toBe(`https://${DOMAIN}/mcp/oauth/authorize?${QUERY}`)
    // A flow cookie set on the slug host would never reach /complete on the canonical host.
    expect(String(res.headers['set-cookie'] ?? '')).not.toContain('mcp_flow')
  })

  it('does not redirect /mcp/oauth/authorize on the custom domain', async () => {
    const res = await app.inject({ method: 'GET', url: `/mcp/oauth/authorize?${QUERY}`, headers: { host: DOMAIN } })
    expect(res.statusCode).not.toBe(301)
  })

  it('redirects /mcp/oauth/complete from the slug host only', async () => {
    const sid = await signIn(db, pt.id, `f1-${STAMP}`)
    const cookie = `${SESSION_COOKIE}=${sid}`
    const onSlug = await app.inject({ method: 'GET', url: '/mcp/oauth/complete?req=abc', headers: { host: SLUG_HOST, cookie } })
    expect(onSlug.statusCode).toBe(301)
    expect(onSlug.headers.location).toBe(`https://${DOMAIN}/mcp/oauth/complete?req=abc`)
    const onDomain = await app.inject({ method: 'GET', url: '/mcp/oauth/complete?req=abc', headers: { host: DOMAIN, cookie } })
    expect(onDomain.statusCode, 'the handler runs on the custom domain').toBe(400)
  })

  it('does not redirect the token and register POSTs', async () => {
    for (const url of ['/mcp/oauth/token', '/mcp/oauth/register']) {
      const res = await app.inject({ method: 'POST', url, headers: { host: SLUG_HOST, 'content-type': 'application/json' }, payload: '{}' })
      expect(res.statusCode, `${url} must stay live on the slug host`).not.toBe(301)
    }
  })
})

describe('/auth/me announces the canonical origin', () => {
  it('returns the custom domain to a member on the slug host', async () => {
    const sid = await signIn(db, pt.id, `f2-${STAMP}`)
    const res = await app.inject({ method: 'GET', url: '/auth/me', headers: { host: SLUG_HOST, cookie: `${SESSION_COOKIE}=${sid}` } })
    expect(res.statusCode).toBe(200)
    expect((res.json() as { canonicalOrigin: string | null }).canonicalOrigin).toBe(`https://${DOMAIN}`)
  })

  it('returns null for a tenant with no custom domain', async () => {
    const bare = await privateTenant(admin, 'tcanonmebare')
    const bareDb = await acquireTenantDb(asTenant(bare.id))
    try {
      const sid = await signIn(bareDb, bare.id, `f2b-${STAMP}`)
      const res = await app.inject({ method: 'GET', url: '/auth/me', headers: { host: `${bare.slug}.localhost`, cookie: `${SESSION_COOKIE}=${sid}` } })
      expect(res.statusCode).toBe(200)
      expect((res.json() as { canonicalOrigin: string | null }).canonicalOrigin).toBeNull()
    } finally {
      await bareDb.release()
      await bare.dispose()
    }
  }, 60_000)
})

// The public sign-in data carries the same origin so the SPA can move to the canonical host first.
describe('/auth/login-options announces the canonical origin', () => {
  it('names the custom domain from the slug host and from the domain itself, with no session', async () => {
    for (const host of [SLUG_HOST, DOMAIN]) {
      const res = await app.inject({ method: 'GET', url: '/auth/login-options', headers: { host } })
      expect(res.statusCode, host).toBe(200)
      expect((res.json() as { canonicalOrigin: string | null }).canonicalOrigin, host).toBe(`https://${DOMAIN}`)
    }
  })

  it('is null for a tenant with no custom domain, and keeps the existing fields', async () => {
    const bare = await privateTenant(admin, 'tcanonoptsbare')
    try {
      const res = await app.inject({ method: 'GET', url: '/auth/login-options', headers: { host: `${bare.slug}.localhost` } })
      expect(res.statusCode).toBe(200)
      const body = res.json() as { canonicalOrigin: string | null; methods: string[]; connections: unknown[] }
      expect(body.canonicalOrigin).toBeNull()
      expect(Array.isArray(body.methods)).toBe(true)
      expect(Array.isArray(body.connections)).toBe(true)
    } finally {
      await bare.dispose()
    }
  }, 60_000)

  it('returns 404 for a host that resolves to no tenant', async () => {
    const res = await app.inject({ method: 'GET', url: '/auth/login-options', headers: { host: `nobody-${STAMP}.localhost` } })
    expect(res.statusCode).toBe(404)
  })
})

// After the liveness sweep demotes a domain the slug host is canonical again. The tests apply the
// sweep's writes directly, because recheckCustomDomains itself would demote other suites' domains too.
describe('automatic demotion of the custom domain', () => {
  const demoteLikeTheSweep = async () => {
    await admin`UPDATE custom_domains SET status = 'pending', check_failures = check_failures + 1, last_checked_at = now(), auto_demoted_at = now() WHERE domain = ${DOMAIN}`
    await admin`UPDATE tenants SET custom_domain = NULL WHERE id = ${pt.id}`
  }
  const reverify = () => verifyCustomDomain(db, { tenantId: pt.id, domain: DOMAIN }, { resolveTxt })
  const onSlug = (url: string) => app.inject({ method: 'GET', url, headers: { host: SLUG_HOST } })
  const movesToDomain = (res: { statusCode: number; headers: Record<string, unknown> }) =>
    res.statusCode === 301 || String(res.headers.location ?? '').includes(DOMAIN)

  it('stops redirecting from the slug host after demotion', async () => {
    const surfaces = [`/pub/${pageId}`, '/robots.txt', '/sitemap.xml', '/auth/login?returnTo=%2Fabc']
    // while verified, all of them redirect
    for (const url of surfaces) expect(movesToDomain(await onSlug(url)), `${url} redirects while the domain is verified`).toBe(true)
    await demoteLikeTheSweep()
    try {
      for (const url of surfaces) {
        const res = await onSlug(url)
        expect(res.statusCode, `${url}: ${res.statusCode}`).not.toBe(301)
        expect(movesToDomain(res), `${url} must not point at the demoted domain (Location: ${String(res.headers.location)})`).toBe(false)
      }
      const page = await onSlug(`/pub/${pageId}`)
      expect(page.statusCode, 'the public page renders on the slug host again').toBe(200)
      expect(page.body, 'the canonical tag no longer names the domain').not.toContain(`https://${DOMAIN}`)
      const robots = await onSlug('/robots.txt')
      expect(robots.statusCode).toBe(200)
    } finally {
      await reverify()
    }
  }, 60_000)

  it('returns a null canonicalOrigin after demotion', async () => {
    await demoteLikeTheSweep()
    try {
      const res = await app.inject({ method: 'GET', url: '/auth/login-options', headers: { host: SLUG_HOST } })
      expect(res.statusCode).toBe(200)
      expect((res.json() as { canonicalOrigin: string | null }).canonicalOrigin).toBeNull()
    } finally {
      await reverify()
    }
  }, 60_000)

  it('redirects again once the domain is re-verified', async () => {
    await demoteLikeTheSweep()
    await reverify()
    const res = await onSlug(`/pub/${pageId}`)
    expect(res.statusCode).toBe(301)
    expect(res.headers.location).toBe(`https://${DOMAIN}/pub/${pageId}`)
  }, 60_000)
})

// The publication check runs before the canonical redirect, so an unpublished tenant answers like
// an unknown host and a 301 does not reveal that it exists.
describe('a tenant that has not published never answers with a redirect toward its custom domain', () => {
  const onSlug = (url: string) => app.inject({ method: 'GET', url, headers: { host: SLUG_HOST } })
  const onUnknown = (url: string) => app.inject({ method: 'GET', url, headers: { host: `nobody-${STAMP}.localhost` } })
  const setPublic = (on: boolean) => admin`UPDATE tenant_settings SET public_enabled = ${on} WHERE tenant_id = ${pt.id}`

  it('answers like an unknown host on public routes once unpublished', async () => {
    const urls = [`/pub/${pageId}`, `/pub/space/${spaceId}`, '/robots.txt', '/sitemap.xml']
    for (const url of urls) {
      const res = await onSlug(url)
      expect(res.statusCode, `${url} redirects while published`).toBe(301)
      expect(res.headers.location).toBe(`https://${DOMAIN}${url}`)
    }
    await setPublic(false)
    try {
      for (const url of urls) {
        const res = await onSlug(url)
        const unknown = await onUnknown(url)
        expect(res.statusCode, `${url}: ${res.statusCode}`).not.toBe(301)
        expect(res.headers.location, `${url} must carry no Location`).toBeUndefined()
        expect(res.statusCode, `${url}: same status as an unknown host`).toBe(unknown.statusCode)
        expect(res.body, `${url}: same body as an unknown host`).toBe(unknown.body)
      }
      expect((await onSlug(`/pub/${pageId}`)).statusCode).toBe(404)
      expect((await onSlug('/robots.txt')).body).toBe('User-agent: *\nDisallow: /\n')
    } finally {
      await setPublic(true)
    }
    expect((await onSlug(`/pub/${pageId}`)).statusCode).toBe(301)
  }, 60_000)

  it('returns 404 on the custom domain while unpublished', async () => {
    await setPublic(false)
    try {
      const res = await app.inject({ method: 'GET', url: `/pub/${pageId}`, headers: { host: DOMAIN } })
      expect(res.statusCode).toBe(404)
      expect(res.headers.location).toBeUndefined()
    } finally {
      await setPublic(true)
    }
  })
})
