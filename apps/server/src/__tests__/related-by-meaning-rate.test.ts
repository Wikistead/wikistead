// The per-IP cap on the two "related by meaning" routes reachable without an account. Each case uses
// its own client address so that reruns never share a bucket.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { createSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const MAX = 3
process.env.SIMILAR_RL_IP_MAX = String(MAX)

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 3600 }
const dev = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }
const TAG = `rlmeaning${Date.now().toString(36)}`

let app: FastifyInstance
let db: TenantDb
let S: string
let P: string
let guestAuth: string

// A fresh address per case: 10.<run>.<n>.<n>, never reused inside this run.
const run = Math.floor(Math.random() * 200) + 20
let n = 0
const freshIp = () => { n += 1; return `10.${run}.${Math.floor(n / 250)}.${(n % 250) + 1}` }

const guestSimilar = (ip: string) =>
  app.inject({ method: 'GET', url: `/pages/${P}/similar`, headers: { host: 'dev.localhost', authorization: guestAuth }, remoteAddress: ip })
const memberSimilar = (ip: string) =>
  app.inject({ method: 'GET', url: `/pages/${P}/similar`, headers: dev, remoteAddress: ip })
// A nonexistent page id returns 404 until the cap, then 429, because the cap is checked first.
const publicRelated = (ip: string, pageId = `${TAG}-missing`) =>
  app.inject({ method: 'GET', url: `/public/pages/${pageId}/related`, headers: { host: 'dev.localhost' }, remoteAddress: ip })

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  S = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `${TAG}-s` })).id
  P = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId: S, userId: 'dev-user', title: `${TAG} P`, parentId: null })).id
  const r = await app.inject({ method: 'POST', url: '/share-links', headers: dev, payload: { resource: { type: 'page', id: P }, capability: 'view', expiresInSeconds: null } })
  expect(r.statusCode, r.body).toBe(201)
  const linkId = (r.json() as { id: string }).id
  const token = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: linkId, resource: { type: 'page', id: P }, capability: 'view', anonId: `anon:${Date.now().toString(16).slice(-12).padStart(12, '0')}` })
  guestAuth = `Bearer ${token}`
}, 60_000)

afterAll(async () => {
  await deleteObjectTuples(fgaClient, `page:${P}`).catch(() => {})
  await deleteObjectTuples(fgaClient, `space:${S}`).catch(() => {})
  await admin`DELETE FROM search_outbox WHERE page_id = ${P}`.catch(() => {})
  await admin`DELETE FROM pages WHERE space_id = ${S}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${S}`.catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 60_000)

describe('per-IP cap on the anonymous related-by-meaning routes', () => {
  it('caps a guest per address', async () => {
    const ip = freshIp()
    for (let i = 0; i < MAX; i++) {
      const res = await guestSimilar(ip)
      expect(res.statusCode, res.body).toBe(200)
    }
    const over = await guestSimilar(ip)
    expect(over.statusCode, over.body).toBe(429)
    expect(over.headers['retry-after']).toBeDefined()
    expect(over.headers['cache-control']).toBe('private, no-store')
    expect((await guestSimilar(freshIp())).statusCode).toBe(200)
  })

  it('caps a public reader the same way as for a missing page', async () => {
    const ip = freshIp()
    for (let i = 0; i < MAX; i++) expect((await publicRelated(ip)).statusCode).toBe(404)
    const over = await publicRelated(ip)
    expect(over.statusCode, over.body).toBe(429)
    expect((await publicRelated(freshIp())).statusCode).toBe(404)
  })

  it('counts guests and public readers separately', async () => {
    const ip = freshIp()
    for (let i = 0; i < MAX; i++) await publicRelated(ip)
    expect((await publicRelated(ip)).statusCode).toBe(429)
    expect((await guestSimilar(ip)).statusCode).toBe(200)
  })

  it('never caps a member', async () => {
    const ip = freshIp()
    for (let i = 0; i < MAX * 3; i++) {
      const res = await memberSimilar(ip)
      expect(res.statusCode, res.body).toBe(200)
    }
  })

  it('returns 503 to guests and readers when the limiter fails', async () => {
    const spy = vi.spyOn(app.valkey, 'incr').mockRejectedValue(new Error('valkey down'))
    try {
      const ip = freshIp()
      const g = await guestSimilar(ip)
      expect(g.statusCode, g.body).toBe(503)
      const p = await publicRelated(ip)
      expect(p.statusCode, p.body).toBe(503)
      expect((await memberSimilar(ip)).statusCode).toBe(200)
      expect(spy).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})
