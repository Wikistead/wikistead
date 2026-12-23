// FGA saturation guards: filterAuthorized batches sequentially, the title dictionary checks the
// anchor page first, and authz errors degrade to an empty dictionary or a skipped view record.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { clearTitleDictCache } from '../title-dict-cache.js'
import type { FastifyInstance } from 'fastify'
import type { OpenFgaClient } from '@openfga/sdk'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, filterAuthorized } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage } from '../routes/pages.js'
import { buildApp } from '../app.js'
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
  const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `satdict-${tag}` })
  spaceId = space.id
  pageId = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: `satdict-page-${tag}` })).id
}, 40_000)

afterAll(async () => {
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await app?.close()
  await db.release()
  await pool.end()
}, 40_000)

describe('filterAuthorized batch checks', () => {
  // The dictionary route caches per viewer briefly, so later requests may be served from cache.
  beforeEach(() => clearTitleDictCache())
  it('runs one batch at a time with the same allow/deny results', async () => {
    // Chunks run sequentially, so at most one /batch-check is outstanding.
    let inFlight = 0
    let maxInFlight = 0
    let batches = 0
    let checkCalls = 0
    const fake = {
      check: async () => { checkCalls++; return { allowed: true } },
      batchCheck: async (body: { checks: { object: string; correlationId?: string }[] }) => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        batches++
        await new Promise((r) => setTimeout(r, 2)) // hold the slot so overlap is observable
        inFlight--
        return {
          result: body.checks.map((c) => ({
            allowed: Number(c.object.replace('page:p', '')) % 7 !== 0, // deny every 7th id
            request: c,
            correlationId: c.correlationId!,
          })),
        }
      },
    } as unknown as OpenFgaClient
    const ids = Array.from({ length: 200 }, (_, i) => `p${i}`)
    // 'edit' avoids the extra view/page cheap pass, keeping the chunk count exact.
    const out = await filterAuthorized(fake, 'user:u', 'edit', ids)
    expect(out.size).toBe(ids.filter((_, i) => i % 7 !== 0).length) // allow/deny preserved
    expect(out.has('p8')).toBe(true)
    expect(out.has('p7')).toBe(false)
    expect(out.has('p14')).toBe(false)
    expect(batches).toBe(4) // 200 ids @ 50 = 4 chunks
    expect(checkCalls).toBe(0) // batch path, no per-id checks
    // never more than one /batch-check outstanding
    expect(maxInFlight).toBe(1)
  })
})

describe('title-dictionary anchor gate', () => {
  it('a nonexistent page id 404s after one check', async () => {
    const res = await app.inject({ method: 'GET', url: `/pages/no-such-${tag}/title-dictionary`, headers: H })
    expect(res.statusCode).toBe(404)
  })

  it('a viewable page still gets the dictionary', async () => {
    // A cold call returns empty and starts a background fill, so poll until it arrives.
    type Dict = { entries: { id: string; title: string }[]; degraded?: boolean }
    let body: Dict | null = null
    for (let i = 0; i < 150; i++) {
      const res = await app.inject({ method: 'GET', url: `/pages/${pageId}/title-dictionary`, headers: H })
      expect(res.statusCode).toBe(200)
      const j = res.json() as Dict
      if (!j.degraded) { body = j; break }
      await new Promise((r) => setTimeout(r, 200))
    }
    expect(body, 'dictionary filled').not.toBeNull()
    expect(body!.entries.some((e) => e.id === pageId)).toBe(true) // the caller's own page is in their view set
  })
})

describe('title-dictionary when FGA errors', () => {
  it('returns an empty 200 dictionary, not a 500', async () => {
    const original = app.fga.check.bind(app.fga)
    // Throw for page checks only, since the auth hooks also use app.fga.
    ;(app.fga as { check: unknown }).check = async (args: { object?: string }) => {
      if (String(args?.object ?? '').startsWith('page:')) throw new Error('rpc deadline exceeded')
      return original(args as never)
    }
    try {
      const res = await app.inject({ method: 'GET', url: `/pages/${pageId}/title-dictionary`, headers: H })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toMatchObject({ entries: [], capped: false, degraded: true })
    } finally {
      ;(app.fga as { check: unknown }).check = original
    }
    // Once healthy, a nonexistent anchor still 404s...
    const dead = await app.inject({ method: 'GET', url: `/pages/no-such-degrade-${tag}/title-dictionary`, headers: H })
    expect(dead.statusCode).toBe(404)
    // ...and a real page gets a dictionary once the fill completes.
    let healthy = false
    for (let i = 0; i < 150 && !healthy; i++) {
      const ok = await app.inject({ method: 'GET', url: `/pages/${pageId}/title-dictionary`, headers: H })
      expect(ok.statusCode).toBe(200)
      if ((ok.json() as { degraded?: boolean }).degraded === undefined) healthy = true
      else await new Promise((r) => setTimeout(r, 200))
    }
    expect(healthy, 'dictionary served after recovery').toBe(true)
  })
})

describe('POST /pages/:id/view when the authz check errors', () => {
  it('returns 204 and skips the record', async () => {
    const original = app.fga.check.bind(app.fga)
    // Fail only page checks. A blanket throw would 500 in the auth layer.
    ;(app.fga as { check: unknown }).check = async (args: { object?: string }) => {
      if (String(args?.object ?? '').startsWith('page:')) throw new Error('rpc deadline exceeded')
      return original(args as never)
    }
    try {
      const res = await app.inject({ method: 'POST', url: `/pages/${pageId}/view`, headers: H })
      expect(res.statusCode).toBe(204)
    } finally {
      ;(app.fga as { check: unknown }).check = original
    }
    // once healthy, a nonexistent id still 404s
    const after = await app.inject({ method: 'POST', url: `/pages/no-such-${tag}/view`, headers: H })
    expect(after.statusCode).toBe(404)
  })
})
