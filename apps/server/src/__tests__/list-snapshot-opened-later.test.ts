// A page published while the anonymous reader could not see it bakes an empty `:::tagged` / `:::children`
// snapshot. Opening it later without republishing (made public, its space made public, made non-private,
// moved into a public space) must re-bake it, or the public page and share-link guests see an empty list.
// The other direction stays closed: a listed page that stops being public leaves the list, and other
// tenants and members are unaffected. Real Postgres, OpenFGA and Fastify.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createSpace, deleteSpace, setSpacePublic } from '../routes/spaces.js'
import {
  createPage, publishPage, setPagePublic, setPagePrivate, unsetPagePrivate, movePage, getPublished, getListResults,
} from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const ydoc = (t: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, t); return d })()))

let pt: PrivateTenant, other: PrivateTenant, db: TenantDb, app: FastifyInstance
let closedSpace: string, openSpace: string
// Hubs, one per way of being opened later.
let hubMadePublic: string, hubSpaceMadePublic: string, hubUnprivated: string, hubMoved: string
// Listed pages: tagged `opened`, and one child of hubMadePublic.
let listedOpen: string, listedLaterPrivate: string, childOfHub: string
const SHARE = 'share_link:list-snapshot-opened-later'
const VIEWER = 'user:lsol-viewer'
const grants: { user: string; relation: string; object: string }[] = []

const HUB_MD = (title: string) => `# ${title}\n\n:::tagged\nopened\n:::\n\n:::children\n:::\n`
const TAGGED_MD = `---\ntags: [opened]\n---\n\nbody\n`
const linksIn = (md: string) => [...md.matchAll(/\(\/p\/([^)]+)\)/g)].map((m) => m[1]!)
const now = () => ({ current_time: new Date().toISOString() })

async function mkPublished(spaceId: string, title: string, md: string, parentId?: string): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user', title, parentId })
  await admin`UPDATE pages SET ydoc = ${ydoc(md)} WHERE id = ${p.id}`
  await publishPage(db, fgaClient, driver, storage, { pageId: p.id, subject: 'user:dev-user', createdBy: 'user:dev-user' })
  return p.id
}
const mkArgs = (pageId: string) => ({ pageId, tenantId: pt.id, userId: 'dev-user', plan: 'business' })
const publicRead = (pageId: string, host = `${pt.slug}.localhost`) =>
  app.inject({ method: 'GET', url: `/public/pages/${pageId}`, headers: { host } })
const bakedResultCount = async (pageId: string): Promise<number> => {
  const [r] = await admin<{ n: number }[]>`
    SELECT COALESCE(SUM(jsonb_array_length(b->'results')), 0)::int AS n
      FROM pages, jsonb_array_elements(published_query_snapshot->'blocks') b WHERE id = ${pageId}`
  return r?.n ?? 0
}

beforeAll(async () => {
  await storage.ensureBucket()
  pt = await privateTenant(admin, 'lsol')
  other = await privateTenant(admin, 'lsolx')
  db = await acquireTenantDb(asTenant(pt.id))
  for (const t of [pt.id, other.id]) {
    await admin`INSERT INTO tenant_settings (tenant_id, public_enabled) VALUES (${t}, true)
                ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = true`
  }
  closedSpace = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: 'dev-user', plan: 'business', name: 'lsol-closed' })).id
  openSpace = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: 'dev-user', plan: 'business', name: 'lsol-open' })).id

  // Listed pages first, each public on its own, so the hubs' tagged lists have something to show.
  listedOpen = await mkPublished(closedSpace, 'Listed Open', TAGGED_MD)
  listedLaterPrivate = await mkPublished(closedSpace, 'Listed Later Private', TAGGED_MD)
  for (const id of [listedOpen, listedLaterPrivate]) await setPagePublic(db, fgaClient, driver, mkArgs(id))

  // Every hub is published while the anonymous reader cannot see it, so its baked list is empty.
  hubMadePublic = await mkPublished(closedSpace, 'Hub Made Public', HUB_MD('Hub Made Public'))
  childOfHub = await mkPublished(closedSpace, 'Child Of Hub', 'child', hubMadePublic)
  await setPagePublic(db, fgaClient, driver, mkArgs(childOfHub))
  // Publishing the hub again after its child exists, still closed: the bake stays empty.
  await admin`UPDATE pages SET ydoc = ${ydoc(HUB_MD('Hub Made Public') + '\n')} WHERE id = ${hubMadePublic}`
  await publishPage(db, fgaClient, driver, storage, { pageId: hubMadePublic, subject: 'user:dev-user', createdBy: 'user:dev-user' })
  hubSpaceMadePublic = await mkPublished(openSpace, 'Hub Space Made Public', HUB_MD('Hub Space Made Public'))
  hubUnprivated = await mkPublished(openSpace, 'Hub Unprivated', HUB_MD('Hub Unprivated'))
  hubMoved = await mkPublished(closedSpace, 'Hub Moved', HUB_MD('Hub Moved'))

  grants.push(
    { user: SHARE, relation: 'view_direct', object: `page:${hubMadePublic}` },
    { user: VIEWER, relation: 'viewer', object: `space:${closedSpace}` },
  )
  await writeTuples(fgaClient, grants)
  app = await buildApp(); await app.ready()
}, 180_000)

afterAll(async () => {
  await app.close()
  await deleteTuples(fgaClient, grants).catch(() => {})
  for (const s of [closedSpace, openSpace]) await deleteSpace(db, fgaClient, driver, { tenantId: pt.id, spaceId: s, userId: 'dev-user' }).catch(() => {})
  await admin`DELETE FROM tenant_settings WHERE tenant_id IN (${pt.id}, ${other.id})`.catch(() => {})
  await other.dispose()
  await pt.dispose()
  await db.release(); await pool.end(); await admin.end()
}, 180_000)

describe('the fixture is what it claims', () => {
  it('every hub baked an empty list while the anonymous reader could not see it', async () => {
    for (const h of [hubMadePublic, hubSpaceMadePublic, hubUnprivated, hubMoved]) expect(await bakedResultCount(h)).toBe(0)
  })
})

describe('a page opened after publishing shows its lists without a republish', () => {
  it('made public: the anonymous reader sees the tagged and child pages', async () => {
    await setPagePublic(db, fgaClient, driver, mkArgs(hubMadePublic))
    const res = await publicRead(hubMadePublic)
    expect(res.statusCode).toBe(200)
    const ids = linksIn(res.json().content)
    expect(ids).toEqual(expect.arrayContaining([listedOpen, listedLaterPrivate, childOfHub]))
  })

  it('made public: a share-link guest sees the same list', async () => {
    const r = await getPublished(db, fgaClient, { pageId: hubMadePublic, subject: SHARE, context: now() })
    expect(linksIn(r.publishedMd ?? '')).toEqual(expect.arrayContaining([listedOpen, listedLaterPrivate, childOfHub]))
  })

  it('its space made public: the anonymous reader sees the list', async () => {
    await setSpacePublic(db, fgaClient, driver, { spaceId: openSpace, tenantId: pt.id, userId: 'dev-user', plan: 'business' })
    const res = await publicRead(hubSpaceMadePublic)
    expect(res.statusCode).toBe(200)
    expect(linksIn(res.json().content)).toEqual(expect.arrayContaining([listedOpen, listedLaterPrivate]))
  })

  it('made non-private inside a public space: the anonymous reader sees the list', async () => {
    await setPagePrivate(db, fgaClient, driver, mkArgs(hubUnprivated))
    // Republished while private: the bake is empty again.
    await admin`UPDATE pages SET ydoc = ${ydoc(HUB_MD('Hub Unprivated') + '\n')} WHERE id = ${hubUnprivated}`
    await publishPage(db, fgaClient, driver, storage, { pageId: hubUnprivated, subject: 'user:dev-user', createdBy: 'user:dev-user' })
    expect(await bakedResultCount(hubUnprivated)).toBe(0)
    expect((await publicRead(hubUnprivated)).statusCode).toBe(404)
    await unsetPagePrivate(db, fgaClient, driver, mkArgs(hubUnprivated))
    const res = await publicRead(hubUnprivated)
    expect(res.statusCode).toBe(200)
    expect(linksIn(res.json().content)).toEqual(expect.arrayContaining([listedOpen, listedLaterPrivate]))
  })

  it('moved out from under a private parent in a public space: the anonymous reader sees the list', async () => {
    const parent = await mkPublished(openSpace, 'Private Parent', 'parent')
    await setPagePrivate(db, fgaClient, driver, mkArgs(parent))
    const hub = await mkPublished(openSpace, 'Hub Under Private', HUB_MD('Hub Under Private'), parent)
    expect(await bakedResultCount(hub)).toBe(0)
    expect((await publicRead(hub)).statusCode).toBe(404)
    await movePage(db, fgaClient, driver, { pageId: hub, userId: 'dev-user', parentId: null })
    const res = await publicRead(hub)
    expect(res.statusCode).toBe(200)
    expect(linksIn(res.json().content)).toEqual(expect.arrayContaining([listedOpen, listedLaterPrivate]))
  })

  it('moved into a public space: the anonymous reader sees the list', async () => {
    await movePage(db, fgaClient, driver, { pageId: hubMoved, userId: 'dev-user', spaceId: openSpace })
    const res = await publicRead(hubMoved)
    expect(res.statusCode).toBe(200)
    expect(linksIn(res.json().content)).toEqual(expect.arrayContaining([listedOpen, listedLaterPrivate]))
  })
})

describe('the opened lists stay closed where they must', () => {
  it('another tenant cannot read the page through its own host', async () => {
    const res = await publicRead(hubMadePublic, `${other.slug}.localhost`)
    expect(res.statusCode).toBe(404)
    expect(res.body).not.toContain('Listed Open')
  })

  it('members keep the literal directive and resolve it live with their own grants', async () => {
    for (const subject of [VIEWER, 'user:dev-user']) {
      const r = await getPublished(db, fgaClient, { pageId: hubMadePublic, subject })
      expect(r.publishedMd).toContain(':::tagged')
      expect(linksIn(r.publishedMd ?? '')).toEqual([])
    }
  })

  describe('after a listed page is made private', () => {
    beforeAll(async () => {
      await setPagePrivate(db, fgaClient, driver, mkArgs(listedLaterPrivate))
    }, 60_000)

    it('the anonymous reader no longer sees its title or id', async () => {
      for (const hub of [hubMadePublic, hubSpaceMadePublic, hubUnprivated, hubMoved]) {
        const content: string = (await publicRead(hub)).json().content
        expect(linksIn(content)).toContain(listedOpen)
        expect(linksIn(content)).not.toContain(listedLaterPrivate)
        expect(content).not.toContain('Listed Later Private')
      }
    })

    it('a share-link guest no longer sees it', async () => {
      const r = await getPublished(db, fgaClient, { pageId: hubMadePublic, subject: SHARE, context: now() })
      expect(linksIn(r.publishedMd ?? '')).not.toContain(listedLaterPrivate)
      expect(r.publishedMd).not.toContain('Listed Later Private')
    })

    it('a space viewer resolving the list live no longer sees it', async () => {
      const rows = await getListResults(db, fgaClient, { pageId: hubMadePublic, name: 'tagged', body: 'opened', subject: VIEWER })
      expect(rows.map((r) => r.id)).toContain(listedOpen)
      expect(rows.map((r) => r.id)).not.toContain(listedLaterPrivate)
    })
  })
})
