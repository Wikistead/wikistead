import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, setEmbedProviders, normalizeEmbedProviders } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const HOST = 'dev.localhost'
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
let db: TenantDb, app: FastifyInstance, spaceId: string, pageId: string

beforeAll(async () => {
  await driver.ensureIndex()
  db = await acquireTenantDb(asTenant(TENANT))
  app = await buildApp(); await app.ready()
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `embed-sp-${Date.now().toString(36)}` })).id
  pageId = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'embed-pg' })).id
  await admin`UPDATE tenant_settings SET embed_providers = '{}' WHERE tenant_id = ${TENANT}`.catch(() => {})
}, 30_000)
afterAll(async () => {
  await deleteObjectTuples(fgaClient, `page:${pageId}`).catch(() => {})
  await admin`DELETE FROM search_outbox WHERE page_id = ${pageId}`.catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${pageId}`.catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release(); await admin.end(); await pool.end()
}, 30_000)

const embed = (url?: string) =>
  app.inject({ method: 'GET', url: `/pages/${pageId}/embed${url ? `?url=${encodeURIComponent(url)}` : ''}`, headers: { host: HOST, authorization: 'Bearer dev-token' } })

describe('GET /pages/:pageId/embed', () => {
  it('the default empty allowlist denies embeds with 403', async () => {
    const res = await embed('https://embed.example.com/x')
    expect(res.statusCode).toBe(403) // viewable, but no allowlisted provider
  })

  it('a missing url is 400', async () => {
    expect((await embed()).statusCode).toBe(400)
  })
})

describe('GET /embed/providers (client iframe allowlist)', () => {
  const providers = () => app.inject({ method: 'GET', url: '/embed/providers', headers: { host: HOST } })

  // Upsert: the tenant_settings row may not exist yet.
  const setProviders = (hosts: string[]) =>
    admin`INSERT INTO tenant_settings (tenant_id, embed_providers) VALUES (${TENANT}, ${admin.array(hosts)})
          ON CONFLICT (tenant_id) DO UPDATE SET embed_providers = ${admin.array(hosts)}`

  it('returns the empty allowlist by default (external embed off, opt-in)', async () => {
    await setProviders([])
    const res = await providers()
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ providers: [] })
  })

  it('returns the operator-configured allowlisted hosts', async () => {
    await setProviders(['youtube.com', 'player.vimeo.com'])
    try {
      const res = await providers()
      expect(res.statusCode).toBe(200)
      expect(res.json().providers).toEqual(['youtube.com', 'player.vimeo.com'])
    } finally {
      await setProviders([])
    }
  })

  // normalizeEmbedProviders: bare, lowercase, deduped hostnames (the isAllowlistedEmbed form)
  describe('normalizeEmbedProviders', () => {
    it('strips scheme/path/port, lowercases, dedupes, drops non-hosts', () => {
      expect(normalizeEmbedProviders([
        'HTTPS://YouTube.com/watch?v=x', '  player.vimeo.com  ', 'youtube.com', 'example.com:8443/a',
        'not a host', 'localhost', '', 123, '.evil.',
      ])).toEqual(['youtube.com', 'player.vimeo.com', 'example.com']) // drops 'localhost', '.evil.' (no dot) and non-strings
    })
    it('returns [] for a non-array', () => {
      expect(normalizeEmbedProviders('youtube.com')).toEqual([])
      expect(normalizeEmbedProviders(undefined)).toEqual([])
    })
  })

  // PUT /embed/providers: admin only, hosts normalised, tenant-scoped
  describe('PUT /embed/providers', () => {
    const put = (providers: unknown) =>
      app.inject({ method: 'PUT', url: '/admin/embed-providers', headers: { host: HOST, authorization: 'Bearer dev-token', 'content-type': 'application/json' }, payload: JSON.stringify({ providers }) })
    const get = () => app.inject({ method: 'GET', url: '/embed/providers', headers: { host: HOST } })
    const setProviders = (hosts: string[]) =>
      admin`INSERT INTO tenant_settings (tenant_id, embed_providers) VALUES (${TENANT}, ${admin.array(hosts)})
            ON CONFLICT (tenant_id) DO UPDATE SET embed_providers = ${admin.array(hosts)}`

    it('a tenant admin writes a normalised allowlist', async () => {
      try {
        const res = await put(['HTTPS://YouTube.com/embed/x', ' player.vimeo.com ', 'youtube.com', 'bad host', ''])
        expect(res.statusCode).toBe(200)
        expect(res.json().providers).toEqual(['youtube.com', 'player.vimeo.com']) // normalised and deduped
        expect((await get()).json().providers).toEqual(['youtube.com', 'player.vimeo.com']) // persisted for this tenant
      } finally {
        await setProviders([])
      }
    })

    it('a non-admin is rejected with 403', async () => {
      // direct call with a sub that is not a tenant admin
      await expect(setEmbedProviders(db, fgaClient, { tenantId: TENANT, userId: 'stranger-not-admin-xyz', providers: ['youtube.com'] }))
        .rejects.toMatchObject({ statusCode: 403 })
      expect((await get()).json().providers).toEqual([]) // unchanged
    })
  })
})

describe('POST /pages/:pageId/plantuml/render', () => {
  const render = (source?: string) =>
    app.inject({
      method: 'POST', url: `/pages/${pageId}/plantuml/render`,
      headers: { host: HOST, authorization: 'Bearer dev-token', 'content-type': 'application/json' },
      payload: JSON.stringify(source !== undefined ? { source } : {}),
    })

  it('degrades to 204 when no render endpoint is configured (operator opt-in not taken)', async () => {
    delete process.env.PLANTUML_RENDER_URL // unconfigured
    const res = await render('@startuml\nA->B\n@enduml')
    expect(res.statusCode).toBe(204) // caller renders the source fence
  })

  it('rejects an empty source (400)', async () => {
    expect((await render('   ')).statusCode).toBe(400)
    expect((await render()).statusCode).toBe(400)
  })
})

describe('GET /pages/:pageId/transclude/:refId', () => {
  const transclude = (refId: string) =>
    app.inject({ method: 'GET', url: `/pages/${pageId}/transclude/${refId}`, headers: { host: HOST, authorization: 'Bearer dev-token' } })

  it('a non-existent ref is a 404', async () => {
    const res = await transclude('does-not-exist-xyz')
    expect(res.statusCode).toBe(404) // same as unviewable
  })

  it('an unpublished viewable ref is the same 404', async () => {
    // Unpublished-but-viewable must be indistinguishable from denied or absent.
    const res = await transclude(pageId)
    expect(res.statusCode).toBe(404)
  })
})
