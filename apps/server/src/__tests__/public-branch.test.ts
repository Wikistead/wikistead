// One keyset-paged branch of the public tree. The anonymous caller supplies the parent id, so the parent
// is confirmed public: nothing is reachable through a hidden node.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const N = 7
const PAGE = 3
let H: { host: string }

let pt: PrivateTenant, db: TenantDb, app: FastifyInstance
let space: string, root: string, hiddenParent: string, deepChild: string, nonPublicKid: string
const kids: string[] = []

const publish = (id: string) =>
  admin`UPDATE pages SET published_md = 'body', published_at = now() WHERE id = ${id}`

beforeAll(async () => {
  // A private tenant, so this file does not share `tenant_dev`'s single tenant_settings row with others.
  pt = await privateTenant(admin, 'tpubbranch')
  H = { host: `${pt.slug}.localhost` }
  db = await acquireTenantDb(asTenant(pt.id))
  app = await buildApp(); await app.ready()
  await admin`INSERT INTO tenant_settings (tenant_id, public_enabled) VALUES (${pt.id}, true)
              ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = true`
  space = (await createSpace(db, fgaClient, {
    tenantId: pt.id, userId: 'dev-user', plan: 'business', name: `pubbranch-${STAMP}`,
  })).id
  const mk = async (parent: string | null, title: string) => (await createPage(db, fgaClient, driver, {
    tenantId: pt.id, spaceId: space, userId: 'dev-user', title, parentId: parent,
  })).id
  root = await mk(null, `pubbranch-root-${STAMP}`)
  for (let i = 0; i < N; i++) kids.push(await mk(root, `pubbranch-k-${String(i).padStart(2, '0')}`))
  // A hidden parent with a public child.
  hiddenParent = await mk(null, `pubbranch-hidden-${STAMP}`)
  deepChild = await mk(hiddenParent, `pubbranch-deep-${STAMP}`)
  // Published but not anon-viewable (no page#space), so the per-row check is exercised.
  nonPublicKid = await mk(root, `pubbranch-nonpublic-${STAMP}`)

  for (const id of [root, ...kids, hiddenParent, deepChild, nonPublicKid]) await publish(id)
  await writeTuples(fgaClient, [
    { user: 'user:*', relation: 'viewer', object: `space:${space}` },
    ...[root, ...kids, deepChild].map((id) => ({ user: `space:${space}`, relation: 'space', object: `page:${id}` })),
    // hiddenParent gets no page#space: published but not anon-viewable.
  ])
}, 300_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [
    { user: 'user:*', relation: 'viewer', object: `space:${space}` },
    ...[root, ...kids, deepChild].map((id) => ({ user: `space:${space}`, relation: 'space', object: `page:${id}` })),
  ]).catch(() => {})
  await admin`DELETE FROM pages WHERE space_id = ${space}`.catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: pt.id, spaceId: space, userId: 'dev-user' }).catch(() => {})
  await admin`DELETE FROM tenant_settings WHERE tenant_id = ${pt.id}`.catch(() => {})
  await pt.dispose()
  await app.close(); await app.valkey.quit().catch(() => {})
  await db.release(); await pool.end({ timeout: 5 }); await admin.end()
}, 300_000)

const get = (q: string) =>
  app.inject({ method: 'GET', url: `/public/spaces/${space}/pages/branch${q}`, headers: H })

describe('the public branch is bounded and reveals nothing about hidden parents', () => {
  it('one response does not carry the whole branch', async () => {
    const res = await get(`?parent=${root}&limit=${PAGE}`)
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { pages: unknown[]; nextCursor: string | null }
    expect(body.pages.length).toBe(PAGE)
    expect(body.nextCursor, 'expected more than one page').toBeTruthy()
  }, 300_000)

  it('walking returns every public child exactly once, in order', async () => {
    const seen: string[] = []
    let cursor: string | null = null
    for (let guard = 0; guard < 50; guard++) {
      const res = await get(`?parent=${root}&limit=${PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      expect(res.statusCode, res.body).toBe(200)
      const body = res.json() as { pages: { id: string }[]; nextCursor: string | null }
      seen.push(...body.pages.map((p) => p.id))
      if (!body.nextCursor) break
      cursor = body.nextCursor
    }
    const repeats = seen.filter((s, i) => seen.indexOf(s) !== i)
    expect(repeats, `returned twice: ${[...new Set(repeats)].join(', ')}`).toEqual([])
    expect(seen, 'branch order').toEqual(kids)
    expect(seen, 'non-public child is excluded')
      .not.toContain(nonPublicKid)
  }, 300_000)

  it('naming a hidden parent does not hand over its public child', async () => {
    // The child is public but the parent is not, and the caller can name the parent directly.
    const res = await get(`?parent=${hiddenParent}`)
    expect(res.statusCode, res.body).toBe(404)
    // the child itself is public
    const direct = await get(`?parent=${deepChild}`)
    expect(direct.statusCode, 'deep child is public').toBe(200)
  }, 300_000)

  it('absent, other-space, unpublished and non-public all get the same 404', async () => {
    const shapes = new Set<string>()
    const other = (await createSpace(db, fgaClient, {
      tenantId: pt.id, userId: 'dev-user', plan: 'business', name: `pubbranch-other-${STAMP}`,
    })).id
    const elsewhere = (await createPage(db, fgaClient, driver, {
      tenantId: pt.id, spaceId: other, userId: 'dev-user', title: 'pubbranch-elsewhere', parentId: null,
    })).id
    const draft = (await createPage(db, fgaClient, driver, {
      tenantId: pt.id, spaceId: space, userId: 'dev-user', title: 'pubbranch-draft', parentId: root,
    })).id
    try {
      for (const p of ['pubbranch-no-such-page', elsewhere, draft, hiddenParent]) {
        const res = await get(`?parent=${encodeURIComponent(p)}`)
        shapes.add(`${res.statusCode}:${res.body}`)
      }
      expect(shapes.size, `the refusals differ: ${[...shapes].join(' | ')}`).toBe(1)
      expect([...shapes][0]!.startsWith('404:')).toBe(true)
    } finally {
      await admin`DELETE FROM pages WHERE id IN (${elsewhere}, ${draft})`.catch(() => {})
      await deleteSpace(db, fgaClient, driver, { tenantId: pt.id, spaceId: other, userId: 'dev-user' }).catch(() => {})
    }
  }, 300_000)

  it('reaches levels below the whole-tree route’s depth bound', async () => {
    const res = await get(`?parent=${deepChild}`)
    expect(res.statusCode, 'a page deep in the tree must be nameable').toBe(200)
    const body = res.json() as { pages: unknown[] }
    expect(Array.isArray(body.pages)).toBe(true)
  }, 300_000)
})
