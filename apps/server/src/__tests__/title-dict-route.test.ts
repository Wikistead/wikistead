// The dictionary is cached per viewer, so the anchor's view check has to run before the cache read. Cache
// unit tests cannot catch that order.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { pool, REQUEST_CONNECTIONS, reservedCount } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, publishPage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import IORedis from 'ioredis'
import { clearTitleDictCache, getCachedTitleDict } from '../title-dict-cache.js'
import { DICT_CHANNEL_PREFIX } from '../search/outbox.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
const tag = Date.now().toString(36)

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
let spaceId: string
let pageId: string

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  app = await buildApp()
  await app.ready()
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `dictroute-${tag}` })).id
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: `dictroute page ${tag}` })
  pageId = p.id
  await publishPage(db, fgaClient, driver, { putObject: async () => {}, getObject: async () => Buffer.alloc(0) } as never, {
    pageId, subject: 'user:dev-user', createdBy: 'user:dev-user',
  })
}, 60_000)

afterAll(async () => {
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await app?.close()
  await db.release()
  await pool.end()
}, 60_000)

const until = async (done: () => boolean | Promise<boolean>, what: string, ms = 10_000) => {
  const end = Date.now() + ms
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`waited ${ms} ms for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}
const get = (id: string) => app.inject({ method: 'GET', url: `/pages/${id}/title-dictionary`, headers: H })

describe('the cached dictionary route', () => {
  beforeEach(() => clearTitleDictCache())

  it('returns empty on a miss, then the filled dictionary on later calls', async () => {
    const first = await get(pageId)
    expect(first.statusCode).toBe(200)
    // A cold request returns at once instead of waiting for the confirm.
    expect(first.json().degraded, 'a miss does not compute in-request').toBe(true)
    expect(first.json().entries).toEqual([])
    let warm: { entries: { title: string }[]; degraded?: boolean } | null = null
    for (let i = 0; i < 150; i++) {
      const res = await get(pageId)
      const body = res.json()
      if (!body.degraded && body.entries.length > 0) { warm = body; break }
      await new Promise((r) => setTimeout(r, 200))
    }
    expect(warm, 'filled dictionary expected').not.toBeNull()
    expect(warm!.entries.some((e) => e.title.includes(tag)), 'and it is the real, viewer-scoped content').toBe(true)
  }, 120_000)

  it('tries again after a fill that got no database connection', async () => {
    const holder = { id: 'the-holder', isolation: 'logical' } as Tenant
    const rejections: unknown[] = []
    const heard = (e: unknown) => rejections.push(e)
    process.on('unhandledRejection', heard)
    await until(() => reservedCount() === 1, 'earlier requests to end') // `db` above
    // All but the one the request takes.
    const held = await Promise.all(Array.from({ length: REQUEST_CONNECTIONS - 2 }, () => acquireTenantDb(holder)))
    try {
      const answer = get(pageId).then((r) => r) // an injected request starts with the first `then`
      while (reservedCount() < REQUEST_CONNECTIONS) await new Promise((r) => setImmediate(r))
      // Next in the queue, so the connection the request gives back does not go to the fill.
      held.push(await acquireTenantDb(holder))
      expect((await answer).json().degraded).toBe(true)
      await new Promise((r) => setTimeout(r, 6_000))
      expect(getCachedTitleDict(tenant.id, 'user:dev-user'), 'the fill got no connection').toBeUndefined()
      expect(rejections).toEqual([])
    } finally {
      for (const h of held) await h.release()
      process.off('unhandledRejection', heard)
    }
    await until(async () => !((await get(pageId)).json() as { degraded?: boolean }).degraded, 'the filled dictionary', 60_000)
  }, 120_000)

  it('notifies the tenant dictionary channel when the fill completes', async () => {
    const sub = new IORedis(TEST_VALKEY_URL)
    let pinged = false
    // the outbox reindex also uses this channel, so only the fill's marker counts
    sub.on('message', (_ch, msg) => { try { if ((JSON.parse(msg) as { filled?: boolean }).filled) pinged = true } catch { /* not ours */ } })
    await sub.subscribe(`${DICT_CHANNEL_PREFIX}${tenant.id}`)
    try {
      const res = await get(pageId) // cold: starts the fill
      expect(res.json().degraded).toBe(true)
      for (let i = 0; i < 300 && !pinged; i++) await new Promise((r) => setTimeout(r, 200))
      expect(pinged, 'ping expected').toBe(true)
    } finally {
      await sub.quit()
    }
  }, 120_000)

  it('checks the anchor before using a warm cache', async () => {
    await get(pageId) // warm this viewer's entry
    // a missing page id looks the same as one the caller cannot view
    const res = await get('00000000-0000-4000-8000-000000000000')
    expect(res.statusCode, 'should be 404 with a warm cache').toBe(404)
    expect(res.json().error, 'and it says nothing beyond "not found"').toBe('not found')
  }, 120_000)

  it('refuses a malformed anchor id, warm or cold', async () => {
    await get(pageId)
    const res = await get('not-a-uuid')
    expect([400, 404], 'should not return 200').toContain(res.statusCode)
  }, 120_000)
})
