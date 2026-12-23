// The server resolves a move's anchor ("after page X" or "at the end") and checks for cycles and
// non-sibling anchors. Checked over HTTP, several levels down.
// levels down, with the status a screen would see.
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
let a: string, b: string, c: string, sibling: string, elsewhere: string

const move = (pageId: string, body: Record<string, unknown>) =>
  app.inject({ method: 'PATCH', url: `/pages/${pageId}/move`, headers: H, payload: body })

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  app = await buildApp(); await app.ready()
  space = (await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `moveanchor-${STAMP}`,
  })).id
  other = (await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `moveanchor-other-${STAMP}`,
  })).id
  const mk = async (sp: string, parent: string | null, title: string) => (await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId: sp, userId: 'dev-user', title, parentId: parent,
  })).id
  a = await mk(space, null, `moveanchor-a-${STAMP}`)
  b = await mk(space, a, `moveanchor-b-${STAMP}`)
  c = await mk(space, b, `moveanchor-c-${STAMP}`)      // a > b > c
  sibling = await mk(space, null, `moveanchor-sib-${STAMP}`)
  elsewhere = await mk(other, null, `moveanchor-elsewhere-${STAMP}`)
}, 300_000)

afterAll(async () => {
  for (const id of [c, b, a, sibling, elsewhere]) {
    await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  }
  for (const sp of [space, other]) {
    await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: sp, userId: 'dev-user' }).catch(() => {})
  }
  await app.close(); await app.valkey.quit().catch(() => {})
  await db.release(); await pool.end({ timeout: 5 }); await admin.end()
}, 300_000)

describe('move anchors and cycles are checked server-side', () => {
  it('a deep cycle is refused over HTTP with a usable status', async () => {
    // Two levels down. The client cannot walk ancestors on an unloaded branch.
    const res = await move(a, { parentId: c, afterId: null })
    expect(res.statusCode, `moving a under its own grandchild answered ${res.statusCode}: ${res.body}`).toBe(400)
    // The tree is unchanged.
    const [row] = await admin<{ parent_id: string | null }[]>`SELECT parent_id FROM pages WHERE id = ${a}`
    expect(row!.parent_id, 'the refused move still happened').toBeNull()
  }, 300_000)

  it('a page cannot be moved under itself', async () => {
    const res = await move(b, { parentId: b, afterId: null })
    expect(res.statusCode, res.body).toBe(400)
  }, 300_000)

  it('an anchor that is not a sibling is refused', async () => {
    // An anchor from another branch has no position here.
    const res = await move(sibling, { parentId: null, afterId: c })
    expect(res.statusCode, `an anchor from another branch answered ${res.statusCode}: ${res.body}`).toBe(400)
  }, 300_000)

  it('an anchor from another space is refused', async () => {
    const res = await move(sibling, { parentId: null, afterId: elsewhere })
    expect(res.statusCode, res.body).toBe(400)
  }, 300_000)

  it('a legal move still works and ends up where it was asked to', async () => {
    // A valid anchor still works.
    const res = await move(c, { parentId: a, afterId: b })
    expect(res.statusCode, res.body).toBe(200)
    const [row] = await admin<{ parent_id: string | null }[]>`SELECT parent_id FROM pages WHERE id = ${c}`
    expect(row!.parent_id, 'a legal move did not take').toBe(a)
    // put it back for teardown
    await move(c, { parentId: b, afterId: null })
  }, 300_000)
})
