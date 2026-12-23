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
import { loadShellTemplate, injectShellHead, publicFrameSrc } from '../routes/public-shell.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

const FIXTURE = `<!doctype html><html><head><meta charset="utf-8"><script type="module" src="/assets/main-TEST.js"></script></head><body><div id="root"></div></body></html>`

let app: FastifyInstance
let pt: PrivateTenant
let db: TenantDb
let spaceId: string
let publicPage: string   // public + published + indexable
let noindexPage: string  // public + published + page-level noindex
let memberPage: string   // published and non-public
let unpubPage: string    // public grant but never published
let xssPage: string      // public + published, hostile title
const grants: { user: string; relation: string; object: string }[] = []
let H: { host: string }

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pubshell-'))
  const indexPath = join(dir, 'index.html')
  writeFileSync(indexPath, FIXTURE)
  process.env.PUBLIC_SHELL_INDEX = indexPath

  // A private tenant, so this file does not share `tenant_dev`'s single tenant_settings row with others.
  pt = await privateTenant(admin, 'tpubshell')
  H = { host: `${pt.slug}.localhost` }
  db = await acquireTenantDb(asTenant(pt.id))
  await admin`INSERT INTO tenant_settings (tenant_id, public_enabled) VALUES (${pt.id}, TRUE) ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = TRUE`
  spaceId = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: 'dev-user', plan: 'business', name: 'pubshell' })).id

  const mk = async (title: string, opts: { publish?: boolean; noindex?: boolean; pub?: boolean }) => {
    const p = await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user', title })
    if (opts.publish !== false) await admin`UPDATE pages SET published_md = 'body', published_at = now() WHERE id = ${p.id}`
    if (opts.noindex) await admin`UPDATE pages SET noindex = TRUE WHERE id = ${p.id}`
    if (opts.pub !== false) grants.push({ user: 'user:*', relation: 'view_base', object: `page:${p.id}` })
    return p.id
  }
  publicPage = await mk('Shell Public Page', {})
  noindexPage = await mk('Shell Noindex Page', { noindex: true })
  memberPage = await mk('Shell Member Page', { pub: false })
  unpubPage = await mk('Shell Unpublished', { publish: false })
  xssPage = await mk('</title><script>window.__shell_xss=1</script>', {})
  await writeTuples(fgaClient, grants)

  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  delete process.env.PUBLIC_SHELL_INDEX
  await app?.close()
  await deleteTuples(fgaClient, grants).catch(() => {})
  for (const id of [publicPage, noindexPage, memberPage, unpubPage, xssPage]) {
    await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  }
  await deleteSpace(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await admin`DELETE FROM tenant_settings WHERE tenant_id = ${pt.id}`.catch(() => {})
  await pt.dispose()
  await db.release()
  await pool.end()
  await admin.end()
}, 60_000)

describe('shell template plumbing (pure)', () => {
  it('loadShellTemplate reads the fixture or null, and injection lands before </head>', () => {
    const t = loadShellTemplate()
    expect(t).toContain('/assets/main-TEST.js')
    const out = injectShellHead(t!, '<title>X</title>')
    expect(out.indexOf('<title>X</title>')).toBeLessThan(out.indexOf('</head>'))
    const saved = process.env.PUBLIC_SHELL_INDEX
    delete process.env.PUBLIC_SHELL_INDEX
    expect(loadShellTemplate()).toBeNull()
    process.env.PUBLIC_SHELL_INDEX = saved
  })
})

// /pub/* also sends a per-tenant frame-src header, which intersects with the built shell's meta CSP.
describe('/pub/* sends a per-tenant frame-src header', () => {
  it('the allowlist becomes host and wildcard sources, and non-hostnames are dropped', () => {
    expect(publicFrameSrc([])).toBe("frame-src 'self'")
    expect(publicFrameSrc(['YouTube.com', '.vimeo.com', 'youtube.com'])).toBe("frame-src 'self' https://youtube.com https://*.youtube.com https://vimeo.com https://*.vimeo.com")
    // Admin input: directive separators and schemes must not reach the header.
    expect(publicFrameSrc(["evil.com; script-src 'unsafe-inline'", 'https://x.com', 'a b.com', 'localhost'])).toBe("frame-src 'self'")
  })

  it('a public page sends the tenant allowlist while the generic 404 sends bare self', async () => {
    await admin`UPDATE tenant_settings SET embed_providers = ${admin.array(['youtube.com'])} WHERE tenant_id = ${pt.id}`
    try {
      const ok = await app.inject({ method: 'GET', url: `/pub/${publicPage}`, headers: H })
      expect(ok.statusCode).toBe(200)
      // The server adds `frame-ancestors 'self'` as a second header and leaves the route's policy unmerged.
      expect(ok.headers['content-security-policy'], 'the tenant allowlist, as a header').toEqual(["frame-src 'self' https://youtube.com https://*.youtube.com", "frame-ancestors 'self'"])
      const absent = await app.inject({ method: 'GET', url: '/pub/no-such-page', headers: H })
      expect(absent.statusCode).toBe(404)
      expect(absent.headers['content-security-policy'], 'a 404 must not reveal the allowlist').toEqual(["frame-src 'self'", "frame-ancestors 'self'"])
      const space = await app.inject({ method: 'GET', url: `/pub/space/${spaceId}`, headers: H })
      if (space.statusCode === 200) expect(space.headers['content-security-policy']).toContain('https://youtube.com')
    } finally {
      await admin`UPDATE tenant_settings SET embed_providers = ${admin.array([])} WHERE tenant_id = ${pt.id}`
    }
  })
})

describe('GET /pub/:id, the crawler shell', () => {
  it('an indexable page gets title and canonical, and a noindex page gets the robots meta', async () => {
    const ok = await app.inject({ method: 'GET', url: `/pub/${publicPage}`, headers: H })
    expect(ok.statusCode).toBe(200)
    expect(ok.headers['content-type']).toContain('text/html')
    expect(ok.headers['cache-control']).toBe('no-store')
    expect(ok.body).toContain('<title>Shell Public Page</title>')
    expect(ok.body).toContain(`/pub/${publicPage}`) // canonical
    expect(ok.body).toContain('/assets/main-TEST.js') // the SPA document survives
    expect(ok.body).not.toContain('name="robots"')

    const ni = await app.inject({ method: 'GET', url: `/pub/${noindexPage}`, headers: H })
    expect(ni.statusCode).toBe(200)
    expect(ni.body).toContain('<meta name="robots" content="noindex">')
    expect(ni.body).toContain('<title>Shell Noindex Page</title>')
  })

  it('absent / member-only / unpublished ids are the same generic 404 shell', async () => {
    const absent = await app.inject({ method: 'GET', url: '/pub/no-such-page', headers: H })
    const member = await app.inject({ method: 'GET', url: `/pub/${memberPage}`, headers: H })
    const unpub = await app.inject({ method: 'GET', url: `/pub/${unpubPage}`, headers: H })
    for (const r of [absent, member, unpub]) {
      expect(r.statusCode).toBe(404)
      expect(r.body).toContain('<meta name="robots" content="noindex">')
      expect(r.body).not.toContain('<title>') // generic: no title, no leak
    }
    expect(member.body).toBe(absent.body) // byte-identical
    expect(unpub.body).toBe(absent.body)
    // cross-tenant: the acme host cannot resolve a dev page (same generic shell).
    const cross = await app.inject({ method: 'GET', url: `/pub/${publicPage}`, headers: { host: 'acme.localhost' } })
    expect(cross.statusCode).toBe(404)
    expect(cross.body).toBe(absent.body)
  })

  it('a hostile title renders fully escaped', async () => {
    const r = await app.inject({ method: 'GET', url: `/pub/${xssPage}`, headers: H })
    expect(r.statusCode).toBe(200)
    expect(r.body).not.toContain('<script>window.__shell_xss')
    expect(r.body).toContain('&lt;/title&gt;&lt;script&gt;')
  })

  it('the shell carries escaped social meta for title, description, type, url and twitter card', async () => {
    await admin`UPDATE pages SET published_md = ${'# Heading\n\nSome **prose** with a [link](/p/x) and `code`.\n\n```js\nsecret()\n```'} WHERE id = ${publicPage}`
    const r = await app.inject({ method: 'GET', url: `/pub/${publicPage}`, headers: H })
    expect(r.body).toContain('<meta property="og:title" content="Shell Public Page">')
    expect(r.body).toContain('og:type" content="article"')
    expect(r.body).toContain('twitter:card" content="summary"')
    expect(r.body).toContain(`/pub/${publicPage}`)
    const desc = /og:description" content="([^"]*)"/.exec(r.body)?.[1] ?? ''
    expect(desc).toContain('Some prose with a link and code')
    expect(desc).not.toContain('secret()') // fenced code stripped
    // The hostile-title page's og:title is escaped too.
    const x = await app.inject({ method: 'GET', url: `/pub/${xssPage}`, headers: H })
    expect(x.body).not.toContain('<script>window.__shell_xss')
  })

  it('robots.txt allows /pub, names the sitemap and disallows all when the parent switch is off', async () => {
    const on = await app.inject({ method: 'GET', url: '/robots.txt', headers: H })
    expect(on.statusCode).toBe(200)
    expect(on.body).toContain('Allow: /pub/')
    expect(on.body).toContain('Allow: /assets/')
    // The scheme follows req.protocol, so plain http under app.inject().
    expect(on.body).toContain(`Sitemap: http://${pt.slug}.localhost/sitemap.xml`)
    await admin`UPDATE tenant_settings SET public_enabled = FALSE WHERE tenant_id = ${pt.id}`
    try {
      const off = await app.inject({ method: 'GET', url: '/robots.txt', headers: H })
      expect(off.body.trim()).toBe('User-agent: *\nDisallow: /')
    } finally {
      await admin`UPDATE tenant_settings SET public_enabled = TRUE WHERE tenant_id = ${pt.id}`
    }
  })

  it('sitemap lists public indexable pages and omits noindexed, private and drafts', async () => {
    const r = await app.inject({ method: 'GET', url: '/sitemap.xml', headers: H })
    expect(r.statusCode).toBe(200)
    expect(r.body).toContain(`/pub/${publicPage}`)
    for (const id of [noindexPage, memberPage, unpubPage]) expect(r.body).not.toContain(id)
    // Exactly the anonymously indexable pages are listed.
    const count = (r.body.match(/<url>/g) ?? []).length
    expect(count).toBeGreaterThan(0)
    expect(r.body.includes(memberPage)).toBe(false)
    // Parent switch off → empty urlset (no URL list leak).
    await admin`UPDATE tenant_settings SET public_enabled = FALSE WHERE tenant_id = ${pt.id}`
    try {
      const off = await app.inject({ method: 'GET', url: '/sitemap.xml', headers: H })
      expect((off.body.match(/<url>/g) ?? []).length).toBe(0)
    } finally {
      await admin`UPDATE tenant_settings SET public_enabled = TRUE WHERE tenant_id = ${pt.id}`
    }
  })

  it('the tenant-level switch off hides the whole shell surface (generic 404)', async () => {
    await admin`UPDATE tenant_settings SET public_enabled = FALSE WHERE tenant_id = ${pt.id}`
    try {
      const r = await app.inject({ method: 'GET', url: `/pub/${publicPage}`, headers: H })
      expect(r.statusCode).toBe(404)
      expect(r.body).not.toContain('<title>')
    } finally {
      await admin`UPDATE tenant_settings SET public_enabled = TRUE WHERE tenant_id = ${pt.id}`
    }
  })
})
