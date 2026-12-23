// Moving or reordering does not touch `updated_at` on the page, its subtree or respread siblings.
// Renaming does.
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
import { createPage, deletePage, updatePage } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
const OLD = '2020-01-01T00:00:00.000Z'

let tenant: Tenant, db: TenantDb, app: FastifyInstance
let space: string, other: string
const ids: string[] = []

const mk = async (sp: string, parent: string | null, title: string) => {
  const id = (await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId: sp, userId: 'dev-user', title: `${title}-${STAMP}`, parentId: parent,
  })).id
  ids.push(id)
  return id
}
const move = (pageId: string, body: Record<string, unknown>) =>
  app.inject({ method: 'PATCH', url: `/pages/${pageId}/move`, headers: H, payload: body })
const stamp = async (list: string[]) => {
  await admin`UPDATE pages SET updated_at = ${OLD} WHERE id IN ${admin(list)}`
}
const updatedAt = async (list: string[]) => {
  const rows = await admin<{ id: string; updated_at: Date }[]>`SELECT id, updated_at FROM pages WHERE id IN ${admin(list)}`
  return Object.fromEntries(rows.map((r) => [r.id, r.updated_at.toISOString()]))
}

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  app = await buildApp(); await app.ready()
  space = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `movekeep-${STAMP}` })).id
  other = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `movekeep-o-${STAMP}` })).id
}, 300_000)

afterAll(async () => {
  for (const id of [...ids].reverse()) await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  for (const sp of [space, other]) await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: sp, userId: 'dev-user' }).catch(() => {})
  await app.close(); await app.valkey.quit().catch(() => {})
  await db.release(); await pool.end({ timeout: 5 }); await admin.end()
}, 300_000)

describe('a move or reorder leaves updated_at alone', () => {
  it('moving under a parent keeps updated_at on the page, its subtree and its siblings', async () => {
    const parent = await mk(space, null, 'parent')
    const moved = await mk(space, null, 'moved')
    const child = await mk(space, moved, 'child')
    const sib = await mk(space, null, 'sib')
    const all = [parent, moved, child, sib]
    await stamp(all)
    const res = await move(moved, { parentId: parent, afterId: null })
    expect(res.statusCode, res.body).toBe(200)
    const [row] = await admin<{ parent_id: string | null }[]>`SELECT parent_id FROM pages WHERE id = ${moved}`
    expect(row!.parent_id, 'the move did not apply').toBe(parent)
    expect(Object.values(await updatedAt(all))).toEqual(all.map(() => OLD))
  }, 300_000)

  it('reordering siblings, including a respread, keeps updated_at', async () => {
    const p = await mk(space, null, 'ro-parent')
    const s1 = await mk(space, p, 'ro1')
    const s2 = await mk(space, p, 'ro2')
    const s3 = await mk(space, p, 'ro3')
    const mover = await mk(space, p, 'ro-mover')
    const all = [p, s1, s2, s3, mover]
    // Equal positions force the collapse branch (a respread) when the mover goes between s1 and s2.
    await admin`UPDATE pages SET position = 100 WHERE id IN ${admin([s1, s2, s3])}`
    await stamp(all)
    const res = await move(mover, { parentId: p, afterId: s1 })
    expect(res.statusCode, res.body).toBe(200)
    const pos = await admin<{ id: string; position: number }[]>`SELECT id, position FROM pages WHERE id IN ${admin([s1, s2, s3])}`
    expect(new Set(pos.map((r) => r.position)).size, 'the respread did not run').toBe(3)
    expect(Object.values(await updatedAt(all))).toEqual(all.map(() => OLD))
  }, 300_000)

  it('moving to another space keeps updated_at on the page and its subtree', async () => {
    const top = await mk(space, null, 'xs-top')
    const kid = await mk(space, top, 'xs-kid')
    const dest = await mk(other, null, 'xs-dest')
    const all = [top, kid, dest]
    await stamp(all)
    const res = await move(top, { spaceId: other, parentId: null, afterId: null })
    expect(res.statusCode, res.body).toBe(200)
    const rows = await admin<{ id: string; space_id: string }[]>`SELECT id, space_id FROM pages WHERE id IN ${admin([top, kid])}`
    expect(rows.every((r) => r.space_id === other), 'the subtree did not follow').toBe(true)
    expect(Object.values(await updatedAt(all))).toEqual(all.map(() => OLD))
  }, 300_000)

  it('a rename still bumps updated_at', async () => {
    const id = await mk(space, null, 'rn')
    await stamp([id])
    await updatePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user', title: `renamed-${STAMP}` })
    expect((await updatedAt([id]))[id]).not.toBe(OLD)
  }, 300_000)
})
