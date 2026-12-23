// Canonical URLs use `req.protocol`, so a deployment without TLS still gets working links.
// X-Forwarded-Proto is only believed from a trusted proxy.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { parseTrustProxy } from '../trust-proxy.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const FIXTURE = `<!doctype html><html><head><meta charset="utf-8"><script type="module" src="/assets/main-TEST.js"></script></head><body><div id="root"></div></body></html>`
const admin = postgres(process.env.DATABASE_ADMIN_URL!)

let pt: PrivateTenant
// A published public page, to read the page shell's canonical tag and og:url directly.
let db: TenantDb
let pubPage: string
const grants: { user: string; relation: string; object: string }[] = []
const apps: FastifyInstance[] = []

async function appTrusting(setting: ReturnType<typeof parseTrustProxy>): Promise<FastifyInstance> {
  const app = await buildApp({ trustProxy: setting })
  await app.ready()
  apps.push(app)
  return app
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'canonscheme-'))
  const indexPath = join(dir, 'index.html')
  writeFileSync(indexPath, FIXTURE)
  process.env.PUBLIC_SHELL_INDEX = indexPath

  pt = await privateTenant(admin, 'tcanonscheme')
  await admin`INSERT INTO tenant_settings (tenant_id, public_enabled) VALUES (${pt.id}, TRUE) ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = TRUE`

  db = await acquireTenantDb({ id: pt.id, slug: pt.id, plan: 'business', isolation: 'logical' } as Tenant)
  const driver = new LogicalSearchDriver()
  const spaceId = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: 'dev-user', plan: 'business', name: 'canonscheme-space' })).id
  pubPage = (await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user', title: 'Canonical Origin' })).id
  await admin`UPDATE pages SET published_md = 'body', published_at = now() WHERE id = ${pubPage}`
  grants.push({ user: 'user:*', relation: 'view_base', object: `page:${pubPage}` })
  await writeTuples(fgaClient, grants)
}, 60_000)

afterAll(async () => {
  delete process.env.PUBLIC_SHELL_INDEX
  for (const a of apps) await a.close()
  await deleteTuples(fgaClient, grants).catch(() => {})
  await db?.release()
  await admin`DELETE FROM tenant_settings WHERE tenant_id = ${pt.id}`.catch(() => {})
  await pt.dispose()
  await pool.end()
  await admin.end()
}, 60_000)

describe("the canonical origin's scheme follows the request", () => {
  it('robots.txt and sitemap.xml use http when a trusted proxy declares it', async () => {
    const app = await appTrusting(parseTrustProxy('198.51.100.9'))
    const robots = await app.inject({ method: 'GET', url: '/robots.txt', headers: { host: pt.H.host, 'x-forwarded-proto': 'http' }, remoteAddress: '198.51.100.9' })
    expect(robots.statusCode).toBe(200)
    expect(robots.body).toContain(`Sitemap: http://${pt.H.host}/sitemap.xml`)
    expect(robots.body).not.toContain('https://')

    const sitemap = await app.inject({ method: 'GET', url: '/sitemap.xml', headers: { host: pt.H.host, 'x-forwarded-proto': 'http' }, remoteAddress: '198.51.100.9' })
    expect(sitemap.statusCode).toBe(200)
    expect(sitemap.body).not.toContain('https://')
  });

  it('ignores X-Forwarded-Proto https from an untrusted peer', async () => {
    const app = await appTrusting(parseTrustProxy('198.51.100.9')) // trusts only .9, which excludes the caller below
    const robots = await app.inject({ method: 'GET', url: '/robots.txt', headers: { host: pt.H.host, 'x-forwarded-proto': 'https' }, remoteAddress: '203.0.113.50' })
    expect(robots.statusCode).toBe(200)
    expect(robots.body, 'an untrusted peer cannot upgrade the announced scheme').toContain(`Sitemap: http://${pt.H.host}/sitemap.xml`)
  });

  it('with no trusted proxy, a plain request uses http', async () => {
    const app = await appTrusting(parseTrustProxy(undefined))
    const robots = await app.inject({ method: 'GET', url: '/robots.txt', headers: { host: pt.H.host } })
    expect(robots.statusCode).toBe(200)
    expect(robots.body).toContain(`Sitemap: http://${pt.H.host}/sitemap.xml`)
  });
  // Extracts the two values from the served HTML.
  const headUrls = (html: string) => ({
    canonical: /<link rel="canonical" href="([^"]+)">/.exec(html)?.[1],
    ogUrl: /<meta property="og:url" content="([^"]+)">/.exec(html)?.[1],
  })

  it('the canonical tag and og:url use http when a trusted proxy declares it', async () => {
    const app = await appTrusting(parseTrustProxy('198.51.100.9'))
    const res = await app.inject({ method: 'GET', url: `/pub/${pubPage}`, headers: { host: pt.H.host, 'x-forwarded-proto': 'http' }, remoteAddress: '198.51.100.9' })
    expect(res.statusCode, res.body).toBe(200)
    const want = `http://${pt.H.host}/pub/${pubPage}`
    expect(headUrls(res.body)).toEqual({ canonical: want, ogUrl: want })
  })

  it('the canonical tag and og:url use https when a trusted proxy declares it', async () => {
    const app = await appTrusting(parseTrustProxy('198.51.100.9'))
    const res = await app.inject({ method: 'GET', url: `/pub/${pubPage}`, headers: { host: pt.H.host, 'x-forwarded-proto': 'https' }, remoteAddress: '198.51.100.9' })
    expect(res.statusCode, res.body).toBe(200)
    const want = `https://${pt.H.host}/pub/${pubPage}`
    expect(headUrls(res.body)).toEqual({ canonical: want, ogUrl: want })
  })
});
