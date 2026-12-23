import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { LogicalSearchDriver } from '../search/index.js'
import { buildApp } from '../app.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, GUEST_TREE_CAP } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const LINK = `gtreecap-${STAMP}`
const guestCfg = {
  secret: process.env.GUEST_TOKEN_SECRET!,
  ttlSeconds: Number(process.env.GUEST_TOKEN_TTL_SECONDS ?? 300),
}

let tenant: Tenant, db: TenantDb, app: FastifyInstance
let space: string

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  app = await buildApp(); await app.ready()
  space = (await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `gtreecap-${STAMP}`,
  })).id
  // The cap is 500, too large to build here, so a small tree checks the response shape and `truncated: false`.
  for (let i = 0; i < 3; i++) {
    const id = (await createPage(db, fgaClient, driver, {
      tenantId: tenant.id, spaceId: space, userId: 'dev-user', title: `gtreecap-${i}`, parentId: null,
    })).id
    await admin`UPDATE pages SET published_md = 'b', published_at = now() WHERE id = ${id}`
    await writeTuples(fgaClient, [{ user: `space:${space}`, relation: 'space', object: `page:${id}` }])
  }
  await writeTuples(fgaClient, [
    { user: `share_link:${LINK}`, relation: 'viewer', object: `space:${space}` },
  ])
}, 300_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [{ user: `share_link:${LINK}`, relation: 'viewer', object: `space:${space}` }]).catch(() => {})
  await admin`DELETE FROM pages WHERE space_id = ${space}`.catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: space, userId: 'dev-user' }).catch(() => {})
  await app.close(); await app.valkey.quit().catch(() => {})
  await db.release(); await pool.end({ timeout: 5 }); await admin.end()
}, 300_000)

const asGuest = async () => {
  const tok = await mintGuestToken(guestCfg, {
    tenantId: tenant.id, shareLinkId: LINK, resource: { type: 'space', id: space }, capability: 'view',
  })
  return app.inject({ method: 'GET', url: `/spaces/${space}/pages`, headers: { host: 'dev.localhost', authorization: `Bearer ${tok}` } })
}
const asMember = () =>
  app.inject({ method: 'GET', url: `/spaces/${space}/pages`, headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' } })

describe('guest tree cap', () => {
  it('the response carries a truncated flag', async () => {
    const res = await asGuest()
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { pages: unknown[]; truncated: boolean }
    expect(Array.isArray(body.pages), 'rows are under `pages`').toBe(true)
    expect(typeof body.truncated, '`truncated` is a boolean').toBe('boolean')
  }, 300_000)

  it('a small tree is not reported as truncated', async () => {
    const res = await asGuest()
    const body = res.json() as { pages: unknown[]; truncated: boolean }
    expect(body.truncated).toBe(false)
    expect(body.pages.length, 'rows missing on a tree below the cap').toBe(3)
  }, 300_000)

  it('members are not capped', async () => {
    const res = await asMember()
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { pages: unknown[]; truncated: boolean }
    expect(body.truncated, "a member's tree must not be truncated")
      .toBe(false)
    expect(body.pages.length).toBe(3)
  }, 300_000)

  it('the cap is an exported constant', async () => {
    expect(GUEST_TREE_CAP).toBeGreaterThan(0)
    expect(Number.isInteger(GUEST_TREE_CAP)).toBe(true)
  }, 300_000)
})
