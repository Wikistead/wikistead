import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import {
  createShareLink, listAllShareLinks, revokeShareLink, mintTokenForShareLink, resolveShareExpiry, SHARE_LINK_MAX_LIFETIME_DAYS,
} from '../routes/share-links.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const dev = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }
const DAY = 86_400_000

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
let spaceId: string
let pageId: string

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'customexpiry-space' })).id
  pageId = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'Expiring' })).id
})
afterAll(async () => {
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' })
  await db.release()
  await app.close()
  await pool.end()
})

const post = (payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/share-links', headers: dev, payload: { resource: { type: 'page', id: pageId }, capability: 'view', ...payload } })
const liveCount = async () => (await listAllShareLinks(db, fgaClient, { resource: { type: 'page', id: pageId }, userId: 'dev-user' })).length

describe('resolveShareExpiry', () => {
  const now = Date.parse('2030-01-01T00:00:00Z')
  it('no request means a permanent link', () => {
    expect(resolveShareExpiry(null, null, now)).toBeNull()
    expect(resolveShareExpiry(undefined, undefined, now)).toBeNull()
  })
  it('accepts an absolute date in range and honours its offset', () => {
    expect(resolveShareExpiry(null, '2030-01-02T09:00:00+09:00', now)?.toISOString()).toBe('2030-01-02T00:00:00.000Z')
  })
  it('an absolute date wins over a relative one', () => {
    expect(resolveShareExpiry(60, '2030-01-03T00:00:00Z', now)?.toISOString()).toBe('2030-01-03T00:00:00.000Z')
  })
  it('refuses the past, the present instant, and garbage', () => {
    for (const bad of ['2029-12-31T23:59:59Z', '2030-01-01T00:00:00Z', 'tomorrow', '']) {
      expect(() => resolveShareExpiry(null, bad, now), bad).toThrowError(expect.objectContaining({ statusCode: 400 }))
    }
    expect(() => resolveShareExpiry(-5, null, now)).toThrowError(expect.objectContaining({ code: 'share_expiry_past' }))
    expect(() => resolveShareExpiry(Number.NaN, null, now)).toThrowError(expect.objectContaining({ code: 'share_expiry_invalid' }))
  })
  it('accepts the maximum and refuses one millisecond past it', () => {
    const max = now + SHARE_LINK_MAX_LIFETIME_DAYS * DAY
    expect(resolveShareExpiry(null, new Date(max).toISOString(), now)).not.toBeNull()
    expect(() => resolveShareExpiry(null, new Date(max + 1).toISOString(), now)).toThrowError(expect.objectContaining({ code: 'share_expiry_too_far' }))
    expect(() => resolveShareExpiry(SHARE_LINK_MAX_LIFETIME_DAYS * 86400 + 1, null, now)).toThrowError(expect.objectContaining({ code: 'share_expiry_too_far' }))
  })
})

describe('POST /share-links with an absolute expiry', () => {
  it('stores the chosen instant on the row and the guest can open the link before it', async () => {
    const at = new Date(Date.now() + 30 * DAY)
    const res = await post({ expiresAt: at.toISOString() })
    expect(res.statusCode).toBe(201)
    const link = res.json() as { id: string; expiresAt: string }
    expect(link.expiresAt).toBe(at.toISOString())
    expect(await mintTokenForShareLink(fgaClient, tenant.id, link.id)).not.toBeNull()
    await revokeShareLink(db, fgaClient, { id: link.id, userId: 'dev-user', tenantId: tenant.id })
  })

  it('refuses a past date, a malformed date and a too-far date with a code, and creates nothing', async () => {
    const before = await liveCount()
    const cases: [string, number, string][] = [
      [new Date(Date.now() - 60_000).toISOString(), 400, 'share_expiry_past'],
      ['not-a-date', 400, 'share_expiry_invalid'],
      [new Date(Date.now() + (SHARE_LINK_MAX_LIFETIME_DAYS + 1) * DAY).toISOString(), 400, 'share_expiry_too_far'],
    ]
    for (const [expiresAt, status, code] of cases) {
      const res = await post({ expiresAt })
      expect(res.statusCode, expiresAt).toBe(status)
      expect(res.json()).toMatchObject({ code })
    }
    expect((await post({ expiresInSeconds: -1 })).statusCode).toBe(400)
    expect((await post({ expiresInSeconds: 10 * 365 * 86400 })).statusCode).toBe(400)
    expect(await liveCount()).toBe(before)
  })

  it('ends guest access at the chosen instant', async () => {
    const at = new Date(Date.now() + 2000)
    const res = await post({ expiresAt: at.toISOString() })
    expect(res.statusCode).toBe(201)
    const link = res.json() as { id: string }
    expect(await mintTokenForShareLink(fgaClient, tenant.id, link.id)).not.toBeNull() // before the instant
    await new Promise((r) => setTimeout(r, at.getTime() - Date.now() + 300))
    expect(await mintTokenForShareLink(fgaClient, tenant.id, link.id)).toBeNull() // after it
    await revokeShareLink(db, fgaClient, { id: link.id, userId: 'dev-user', tenantId: tenant.id })
  })

  it('refuses a caller without share authority before reading the date', async () => {
    await expect(
      createShareLink(db, fgaClient, { tenantId: tenant.id, plan: tenant.plan, userId: 'stranger', resource: { type: 'page', id: pageId }, capability: 'view', expiresInSeconds: null, expiresAt: '2000-01-01T00:00:00Z' }),
    ).rejects.toMatchObject({ statusCode: 403 })
  })
})
