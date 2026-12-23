// Baked `:::tagged` / `:::children` lists on a public page drop pages that stopped being public, on every surface
// that serves them, without republishing the host. Real Postgres, OpenFGA and Fastify.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, setPagePrivate, syncPageTags, bakeListSnapshot, getPublished, confirmListSnapshotForAnon, type ListSnapshot } from '../routes/pages.js'
import { resolvePublicCopySource } from '../routes/public-copy.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
let pt: PrivateTenant, db: TenantDb, app: FastifyInstance
let spaceId: string
let hub: string
// One listed page per way of ceasing to be public.
let stays: string, madePrivate: string, offTheWeb: string, trashed: string, unpublished: string
// `:::children` chain: hub > midOffTheWeb > grandStays. Making the middle page private would cascade to the
// grandchild, so it is taken off the web instead.
let midOffTheWeb: string, grandStays: string
const grants: { user: string; relation: string; object: string }[] = []
const SHARE = 'share_link:list-snapshot-read-time'

const fm = (tag: string) => `---\ntags: [${tag}]\n---\n\nbody\n`
const HUB_MD = `# Hub\n\n:::tagged\nreadtime\n:::\n\n:::children\n:::\n`

async function mkPage(title: string, md: string, parentId?: string): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user', title, parentId })
  await admin`UPDATE pages SET published_md = ${md}, published_at = now() WHERE id = ${p.id}`
  await db.tx(async (tx) => syncPageTags(tx, pt.id, p.id, md))
  return p.id
}

const publicGrant = (id: string) => ({ user: 'user:*', relation: 'view_base', object: `page:${id}` })
const privateMarkers = (id: string) => [
  { user: 'user:*', relation: 'private', object: `page:${id}` },
  { user: 'share_link:*', relation: 'private', object: `page:${id}` },
]

const linksIn = (md: string) => [...md.matchAll(/\(\/p\/([^)]+)\)/g)].map((m) => m[1]!)

beforeAll(async () => {
  pt = await privateTenant(admin, 'lsrt')
  db = await acquireTenantDb(asTenant(pt.id))
  await admin`INSERT INTO tenant_settings (tenant_id, public_enabled) VALUES (${pt.id}, true)
              ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = true, public_copy_enabled = true`
  spaceId = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: 'dev-user', plan: 'business', name: 'list-snapshot-space' })).id
  hub = await mkPage('Hub', HUB_MD)
  stays = await mkPage('Still Public', fm('readtime'))
  madePrivate = await mkPage('Later Private', fm('readtime'))
  offTheWeb = await mkPage('Later Off The Web', fm('readtime'))
  trashed = await mkPage('Later Trashed', fm('readtime'))
  unpublished = await mkPage('Later Unpublished', fm('readtime'))
  midOffTheWeb = await mkPage('Mid Later Off The Web', 'mid', hub)
  grandStays = await mkPage('Grand Still Public', 'grand', midOffTheWeb)
  grants.push(
    ...[hub, stays, madePrivate, offTheWeb, trashed, unpublished, midOffTheWeb, grandStays].map(publicGrant),
    { user: SHARE, relation: 'view_direct', object: `page:${hub}` },
  )
  await writeTuples(fgaClient, grants)

  // Bake as publishing the host would, while all listed pages are public.
  const snap = await bakeListSnapshot(db, fgaClient, { pageId: hub, md: HUB_MD })
  await admin`UPDATE pages SET published_query_snapshot = ${JSON.stringify(snap)}::jsonb WHERE id = ${hub}`
  app = await buildApp(); await app.ready()
}, 120_000)

afterAll(async () => {
  await app.close()
  await deleteTuples(fgaClient, grants).catch(() => {})
  await deleteTuples(fgaClient, privateMarkers(madePrivate)).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await admin`DELETE FROM tenant_settings WHERE tenant_id = ${pt.id}`.catch(() => {})
  await pt.dispose()
  await db.release(); await pool.end(); await admin.end()
}, 120_000)

describe('baked list snapshots are re-confirmed when they are served', () => {
  it('serves every listed page while it is public', async () => {
    const res = await app.inject({ method: 'GET', url: `/public/pages/${hub}`, headers: { host: `${pt.slug}.localhost` } })
    expect(res.statusCode).toBe(200)
    const ids = linksIn(res.json().content)
    for (const id of [stays, madePrivate, offTheWeb, trashed, unpublished, midOffTheWeb, grandStays]) expect(ids).toContain(id)
  })

  describe('after listed pages stop being public, without republishing', () => {
    beforeAll(async () => {
      // Removes the public grant and writes the private markers.
      await setPagePrivate(db, fgaClient, driver, { pageId: madePrivate, tenantId: pt.id, userId: 'dev-user', plan: 'business' })
      for (const id of [offTheWeb, midOffTheWeb]) {
        await deleteTuples(fgaClient, [publicGrant(id)])
        grants.splice(grants.findIndex((g) => g.object === `page:${id}` && g.relation === 'view_base'), 1)
      }
      await admin`UPDATE pages SET deleted_at = now() WHERE id = ${trashed}`
      await admin`UPDATE pages SET published_at = NULL WHERE id = ${unpublished}`
    }, 60_000)

    const gone = () => [madePrivate, offTheWeb, trashed, unpublished, midOffTheWeb]
    const goneTitles = ['Later Private', 'Later Off The Web', 'Later Trashed', 'Later Unpublished', 'Mid Later Off The Web']

    it('the public page drops them from the list', async () => {
      const res = await app.inject({ method: 'GET', url: `/public/pages/${hub}`, headers: { host: `${pt.slug}.localhost` } })
      expect(res.statusCode).toBe(200)
      const content: string = res.json().content
      const ids = linksIn(content)
      expect(ids).toContain(stays)
      expect(ids).toContain(grandStays)
      for (const id of gone()) expect(ids).not.toContain(id)
      for (const t of goneTitles) expect(content).not.toContain(t)
    })

    it('a share-link guest reading the host drops them too', async () => {
      const r = await getPublished(db, fgaClient, { pageId: hub, subject: SHARE, context: { current_time: new Date().toISOString() } })
      const ids = linksIn(r.publishedMd ?? '')
      expect(ids).toContain(stays)
      for (const id of gone()) expect(ids).not.toContain(id)
      for (const t of goneTitles) expect(r.publishedMd).not.toContain(t)
    })

    it('copying the public page does not carry them into the copy', async () => {
      const src = await resolvePublicCopySource(`http://${pt.slug}.localhost/pub/${hub}`)
      expect(src).not.toBeNull()
      const ids = linksIn(src!.page.content)
      expect(ids).toContain(stays)
      for (const id of gone()) expect(ids).not.toContain(id)
      for (const t of goneTitles) expect(src!.page.content).not.toContain(t)
    })

    it("a public grandchild moves up to the dropped page's level", async () => {
      const res = await app.inject({ method: 'GET', url: `/public/pages/${hub}`, headers: { host: `${pt.slug}.localhost` } })
      const content: string = res.json().content
      expect(content).toContain(`\n- [Grand Still Public](/p/${grandStays})`)
      expect(content).not.toContain(`  - [Grand Still Public]`)
    })
  })
})

describe('confirmListSnapshotForAnon re-rooting', () => {
  it('lifts the descendants of every dropped ancestor, nested drops included', async () => {
    // Missing ids are dropped. `stays` and `grandStays` are public.
    const snap: ListSnapshot = {
      v: 1,
      blocks: [{
        spec: 'children',
        results: [
          { id: 'b2f1c1de-0000-4000-8000-000000000001', title: 'Gone A', depth: 0 },
          { id: 'b2f1c1de-0000-4000-8000-000000000002', title: 'Gone B', depth: 1 },
          { id: stays, title: 'Kept Deep', depth: 2 },
          { id: grandStays, title: 'Kept Top', depth: 0 },
        ],
      }],
    }
    const out = await confirmListSnapshotForAnon(db.sql, fgaClient, snap)
    expect(out!.blocks[0]!.results).toEqual([
      { id: stays, title: 'Kept Deep', depth: 0 },
      { id: grandStays, title: 'Kept Top', depth: 0 },
    ])
  })

  it('leaves a missing snapshot missing', async () => {
    expect(await confirmListSnapshotForAnon(db.sql, fgaClient, null)).toBeNull()
  })
})
