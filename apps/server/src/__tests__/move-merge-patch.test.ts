// `PATCH /pages/:id/move` is JSON Merge Patch (RFC 7396): an absent member is unchanged and `null`
// clears, so `{}` must not move the page to the root.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { buildApp } from '../app.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }

let tenant: Tenant, db: TenantDb, app: FastifyInstance
let space: string, other: string
const made: string[] = []

const move = (pageId: string, body: Record<string, unknown>) =>
  app.inject({ method: 'PATCH', url: `/pages/${pageId}/move`, headers: H, payload: body })
const row = async (id: string) =>
  (await admin<{ parent_id: string | null; position: number; space_id: string }[]>`SELECT parent_id, position, space_id FROM pages WHERE id = ${id}`)[0]!
const mk = async (sp: string, parent: string | null, title: string) => {
  const id = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId: sp, userId: 'dev-user', title: `movepatch-${title}-${STAMP}`, parentId: parent })).id
  made.push(id)
  return id
}

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  app = await buildApp(); await app.ready()
  space = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `movepatch-${STAMP}` })).id
  other = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `movepatch-o-${STAMP}` })).id
}, 300_000)

afterAll(async () => {
  for (const id of [...made].reverse()) await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  for (const sp of [space, other]) await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: sp, userId: 'dev-user' }).catch(() => {})
  await app.close(); await app.valkey.quit().catch(() => {})
  await db.release(); await pool.end({ timeout: 5 }); await admin.end()
}, 300_000)

describe('PATCH /pages/:id/move is merge-patch', () => {
  it('absent parentId keeps the parent (does not move to the root)', async () => {
    const parent = await mk(space, null, 'p1')
    const child = await mk(space, parent, 'c1')
    const res = await move(child, { afterId: null })
    expect(res.statusCode, res.body).toBe(200)
    expect((await row(child)).parent_id).toBe(parent)
    expect((await move(child, {})).statusCode).toBe(200) // an empty patch is a no-op (it must not move the page to the root)
    expect((await row(child)).parent_id).toBe(parent)
  }, 60_000)

  it('moves to the root on an explicit null parentId', async () => {
    const parent = await mk(space, null, 'p2')
    const child = await mk(space, parent, 'c2')
    const res = await move(child, { parentId: null })
    expect(res.statusCode, res.body).toBe(200)
    expect((await row(child)).parent_id).toBeNull()
  }, 60_000)

  it('keeps the position when afterId is absent and moves to the first slot when null', async () => {
    const parent = await mk(space, null, 'p3')
    const x = await mk(space, parent, 'x')
    const y = await mk(space, parent, 'y')
    const z = await mk(space, parent, 'z')
    const before = await row(z)
    expect((await move(z, { parentId: parent })).statusCode).toBe(200) // parent named, afterId absent
    expect((await row(z)).position, 'absent afterId must not reorder').toBe(before.position)
    expect((await move(z, { afterId: null })).statusCode).toBe(200)
    expect((await row(z)).position, 'afterId: null is the first position').toBeLessThan((await row(x)).position)
    expect((await move(z, { afterId: y })).statusCode).toBe(200)
    expect((await row(z)).position, 'afterId names the slot').toBeGreaterThan((await row(y)).position)
  }, 60_000)

  it('keeps the space when spaceId is absent and moves to the root of a new one', async () => {
    const parent = await mk(space, null, 'p4')
    const child = await mk(space, parent, 'c4')
    expect((await move(child, { parentId: parent })).statusCode).toBe(200)
    expect((await row(child)).space_id).toBe(space)
    const res = await move(child, { spaceId: other })
    expect(res.statusCode, res.body).toBe(200)
    const r = await row(child)
    expect(r.space_id).toBe(other)
    expect(r.parent_id, 'a parent cannot follow the page into another space').toBeNull()
  }, 60_000)

  it('a disallowed move is still refused', async () => {
    const a = await mk(space, null, 'a5')
    const b = await mk(space, a, 'b5')
    expect((await move(a, { parentId: b })).statusCode).toBe(400)
    expect((await move(a, { parentId: a })).statusCode).toBe(400)
  }, 60_000)
})
