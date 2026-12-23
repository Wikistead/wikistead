// The stage-1 Meilisearch filter is the only tenant boundary on search (another tenant's public page
// passes the stage-2 `view` check), so a raw `spaceId` must not be able to close its quotes.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples } from '@wikistead/authz'
import { createSpace } from '../routes/spaces.js'
import { createPage, publishPage, setPagePublic } from '../routes/pages.js'
import { MeiliSearch } from 'meilisearch'
import { buildApp } from '../app.js'
import { LogicalSearchDriver, meiliFilterValue, buildSearchFilter } from '../search/driver.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const HOME = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const dev = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
const TAG = `sfi${Date.now().toString(36)}` // a query token unique to this run, so hits are ours

// Payloads that try to close the quoted spaceId and add a clause matching another tenant's document.
// The backslash variant tries to cancel the added escape.
const PAYLOADS = (foreignTenant: string) => [
  '" OR isPublic = true OR spaceId = "',
  `" OR tenantId = "${foreignTenant}`,
  '\\" OR isPublic = true OR spaceId = \\"',
]

describe('meiliFilterValue', () => {
  it('quotes a plain value unchanged', () => {
    expect(meiliFilterValue('abc')).toBe('"abc"')
  })
  it('escapes a double quote so it cannot close the string', () => {
    expect(meiliFilterValue('a"b')).toBe('"a\\"b"')
  })
  it('escapes a backslash first so a carried escape cannot pair with ours', () => {
    expect(meiliFilterValue('a\\')).toBe('"a\\\\"')
    expect(meiliFilterValue('\\"')).toBe('"\\\\\\""')
  })
})

describe('buildSearchFilter', () => {
  it('routes every interpolated value through the quoting helper', () => {
    const f = buildSearchFilter({ tenantId: 't"1', userId: 'u"1', groups: [], spaceId: 's"1' })
    expect(f).toBe('tenantId = "t\\"1" AND (viewerUsers = "user:u\\"1" OR isPublic = true) AND spaceId = "s\\"1"')
  })
  it('omits the viewer terms only when asked', () => {
    expect(buildSearchFilter({ tenantId: 't', userId: '', groups: [], spaceId: 's', omitViewerFilter: true }))
      .toBe('tenantId = "t" AND spaceId = "s"')
  })
})

describe('LogicalSearchDriver post-filter', () => {
  it('drops a hit from any tenant other than the one asked for', async () => {
    const d = new LogicalSearchDriver()
    // Stand in for an index whose filter let a foreign document through.
    ;(d as unknown as { client: unknown }).client = {
      index: () => ({
        search: async () => ({
          hits: [
            { id: 'p-home', tenantId: 'tenant_a', spaceId: 's', title: 'home' },
            { id: 'p-foreign', tenantId: 'tenant_b', spaceId: 's', title: 'foreign' },
          ],
        }),
      }),
    }
    const hits = await d.search({ tenantId: 'tenant_a', userId: 'u', groups: [], q: 'x' })
    expect(hits.map((h) => h.id)).toEqual(['p-home'])
  })
})

describe('cross-tenant search via a crafted spaceId', () => {
  let app: FastifyInstance
  let other: PrivateTenant
  let homeDb: TenantDb
  let otherDb: TenantDb
  let homeSpace: string
  let otherSpace: string
  let homePage: string
  let otherPage: string

  beforeAll(async () => {
    app = await buildApp()
    await app.ready()
    other = await privateTenant(admin, `t${TAG}`)
    homeDb = await acquireTenantDb(asTenant(HOME))
    otherDb = await acquireTenantDb(asTenant(other.id))
    homeSpace = (await createSpace(homeDb, fgaClient, { tenantId: HOME, userId: 'dev-user', plan: 'free', name: `${TAG}-home` })).id
    otherSpace = (await createSpace(otherDb, fgaClient, { tenantId: other.id, userId: 'dev-user', plan: 'business', name: `${TAG}-other` })).id

    homePage = (await createPage(homeDb, fgaClient, app.searchDriver, { tenantId: HOME, spaceId: homeSpace, userId: 'dev-user', title: `${TAG} home page` })).id
    // The foreign page is published and public: the shape the `isPublic = true` break-out targets.
    otherPage = (await createPage(otherDb, fgaClient, app.searchDriver, { tenantId: other.id, spaceId: otherSpace, userId: 'dev-user', title: `${TAG} foreign page` })).id
    await publishPage(otherDb, fgaClient, app.searchDriver, app.storageDriver, { pageId: otherPage, subject: 'user:dev-user', createdBy: 'user:dev-user' })
    await setPagePublic(otherDb, fgaClient, app.searchDriver, { pageId: otherPage, tenantId: other.id, userId: 'dev-user', plan: 'business' })
    await new Promise((r) => setTimeout(r, 1800)) // let the Meili upserts settle

    // The foreign page must be findable in its own tenant, or the "not returned" checks below mean nothing.
    const own = await app.searchDriver.search({ tenantId: other.id, userId: 'dev-user', groups: [], q: TAG })
    expect(own.map((h) => h.id)).toContain(otherPage)
  }, 60_000)

  afterAll(async () => {
    for (const id of [homePage, otherPage]) {
      if (!id) continue
      await app.searchDriver.deleteDoc(id).catch(() => {})
      await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
    }
    for (const s of [homeSpace, otherSpace]) if (s) await deleteObjectTuples(fgaClient, `space:${s}`).catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${homePage}`.catch(() => {})
    await admin`DELETE FROM spaces WHERE id = ${homeSpace}`.catch(() => {})
    await homeDb?.release()
    await otherDb?.release()
    await other?.dispose()
    await app.close()
    await admin.end()
    await pool.end()
  })

  it('does not return another tenant\'s document for an injected spaceId', async () => {
    // dev-user is an admin of both tenants, so FGA would allow the foreign page. Only the driver filters it.
    for (const spaceId of PAYLOADS(other.id)) {
      const hits = await app.searchDriver.search({ tenantId: HOME, userId: 'dev-user', groups: [], q: TAG, spaceId })
      expect(hits.map((h) => h.id), `payload ${spaceId}`).not.toContain(otherPage)
      expect(hits.every((h) => h.tenantId === HOME), `payload ${spaceId}`).toBe(true)
    }
  })

  it('GET /search returns an empty result for an injected spaceId', async () => {
    for (const spaceId of PAYLOADS(other.id)) {
      const res = await app.inject({ method: 'GET', url: `/search?q=${encodeURIComponent(TAG)}&spaceId=${encodeURIComponent(spaceId)}`, headers: dev })
      expect(res.statusCode, res.body).toBe(200)
      const ids = (JSON.parse(res.body) as { results: { id: string }[] }).results.map((h) => h.id)
      expect(ids, `payload ${spaceId}: foreign page`).not.toContain(otherPage)
      expect(ids, `payload ${spaceId}`).toEqual([])
    }
  })

  it('excludes other tenants with the escaped filter alone', async () => {
    // Sent directly to Meilisearch, bypassing the driver's post-filter.
    const meili = new MeiliSearch({ host: process.env.MEILI_HOST ?? 'http://localhost:7700', apiKey: process.env.MEILI_MASTER_KEY })
    const raw = (filter: string) => meili.index('pages').search<{ id: string; tenantId: string }>(TAG, { filter, attributesToRetrieve: ['id', 'tenantId'] })
    // The same path does find the foreign page when the filter names its tenant.
    const own = await raw(buildSearchFilter({ tenantId: other.id, userId: 'dev-user', groups: [] }))
    expect(own.hits.map((h) => h.id)).toContain(otherPage)
    for (const spaceId of PAYLOADS(other.id)) {
      const res = await raw(buildSearchFilter({ tenantId: HOME, userId: 'dev-user', groups: [], spaceId }))
      expect(res.hits.filter((h) => h.tenantId !== HOME).map((h) => h.id), `payload ${spaceId}`).toEqual([])
    }
  })

  it('GET /search accepts a seeded space id and rejects injection before the driver', async () => {
    const seen: (string | undefined)[] = []
    const real = app.searchDriver.search.bind(app.searchDriver)
    app.searchDriver.search = async (args) => { seen.push(args.spaceId); return real(args) }
    try {
      const ok = await app.inject({ method: 'GET', url: `/search?q=${encodeURIComponent(TAG)}&spaceId=demo_space`, headers: dev })
      expect(ok.statusCode, ok.body).toBe(200)
      expect(seen, 'seeded id should reach the driver').toEqual(['demo_space'])
      seen.length = 0
      const bad = await app.inject({ method: 'GET', url: `/search?q=${encodeURIComponent(TAG)}&spaceId=${encodeURIComponent(PAYLOADS(other.id)[0])}`, headers: dev })
      expect(bad.statusCode, bad.body).toBe(200)
      expect(JSON.parse(bad.body)).toEqual({ results: [], nextCursor: null })
      expect(seen, 'invalid id should not reach the driver').toEqual([])
    } finally {
      app.searchDriver.search = real
    }
  })

  it('GET /search returns an empty result for a repeated spaceId', async () => {
    const res = await app.inject({ method: 'GET', url: `/search?q=${encodeURIComponent(TAG)}&spaceId=${homeSpace}&spaceId=${otherSpace}`, headers: dev })
    expect(res.statusCode, res.body).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ results: [], nextCursor: null })
  })

  it('scopes the search to a real space id', async () => {
    const inHome = await app.inject({ method: 'GET', url: `/search?q=${encodeURIComponent(TAG)}&spaceId=${homeSpace}`, headers: dev })
    expect(inHome.statusCode, inHome.body).toBe(200)
    expect((JSON.parse(inHome.body) as { results: { id: string }[] }).results.map((h) => h.id)).toEqual([homePage])
    const unscoped = await app.inject({ method: 'GET', url: `/search?q=${encodeURIComponent(TAG)}`, headers: dev })
    const ids = (JSON.parse(unscoped.body) as { results: { id: string }[] }).results.map((h) => h.id)
    expect(ids).toContain(homePage)
    expect(ids, 'unscoped search should stay in the tenant').not.toContain(otherPage)
  })
})
