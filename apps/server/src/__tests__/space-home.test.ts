// Space homepages: atomic create (edit gate, 409 on a second create), the pointer hidden from viewers
// who cannot see the home, root listings that omit the home, leaf-only guards, pointer cleared on
// delete, export/import of `_home.md`, and the public route. Real Postgres, OpenFGA and Fastify.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { readFile } from 'node:fs/promises'
import postgres from 'postgres'
import { unzipSync, strFromU8 } from 'fflate'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples, deleteObjectTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createSpace, deleteSpace, createSpaceHome, listAllSpaces, updateSpace } from '../routes/spaces.js'
import { createPage, deletePage, listPages, movePage, publishPage, updatePage } from '../routes/pages.js'
import { buildSpaceExport } from '../export/index.js'
import { importArchive } from '../import/index.js'
import { buildApp } from '../app.js'
import { mintGuestToken } from '@wikistead/auth'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const VIEWER = 'spacehome-viewer'

let app: FastifyInstance
let db: TenantDb
let spaceId: string
const cleanupPages: string[] = []

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  await driver.ensureIndex()
  await storage.ensureBucket()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `spacehome-${Date.now().toString(36)}` })).id
  // a member who can view the space but does not manage it
  await writeTuples(fgaClient, [{ user: `user:${VIEWER}`, relation: 'viewer', object: `space:${spaceId}` }])
}, 60_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [{ user: `user:${VIEWER}`, relation: 'viewer', object: `space:${spaceId}` }]).catch(() => {})
  for (const id of cleanupPages) {
    await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
    await admin`DELETE FROM revisions WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM search_outbox WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${id}`.catch(() => {})
  }
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 60_000)

describe('space home creation and visibility', () => {
  let homeId: string

  it('creates the home with an edit gate and returns 409 on a second create', async () => {
    await expect(createSpaceHome(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'spacehome-nobody' }))
      .rejects.toMatchObject({ statusCode: 403 })
    const created = await createSpaceHome(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user' })
    homeId = created.id
    cleanupPages.push(homeId)
    const [row] = await admin`SELECT home_page_id FROM spaces WHERE id = ${spaceId}`
    expect(row!.home_page_id).toBe(homeId)
    await expect(createSpaceHome(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user' }))
      .rejects.toMatchObject({ statusCode: 409 })
    // the 409 path must not leave an orphan page: only one page has the title
    const pages = await admin`SELECT id FROM pages WHERE space_id = ${spaceId} AND deleted_at IS NULL`
    expect(pages.length).toBe(1)
  })

  it('hides homePageId from a viewer who cannot see the draft home', async () => {
    // the new home is an unpublished draft, visible only to its creator
    const forViewer = await listAllSpaces(db, fgaClient, VIEWER, TENANT)
    const mine = forViewer.find((s) => s.id === spaceId)
    expect(mine, 'the space itself is visible to the viewer').toBeTruthy()
    expect(mine!.homePageId ?? null, 'pointer should be omitted').toBeNull()
    // the creator sees it
    const forCreator = await listAllSpaces(db, fgaClient, 'dev-user', TENANT)
    expect(forCreator.find((s) => s.id === spaceId)!.homePageId).toBe(homeId)
    // after publishing, space members inherit view and get the pointer
    await admin`UPDATE pages SET ydoc = NULL WHERE id = ${homeId}` // keeps the doc empty so publish snapshots ''
    await publishPage(db, fgaClient, driver, storage, { pageId: homeId, subject: 'user:dev-user', createdBy: 'user:dev-user' })
    const after = await listAllSpaces(db, fgaClient, VIEWER, TENANT)
    expect(after.find((s) => s.id === spaceId)!.homePageId).toBe(homeId)
  })

  it('omits the home from listPages', async () => {
    const other = await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'regular' })
    cleanupPages.push(other.id)
    const tree = await listPages(db, fgaClient, { spaceId, subject: 'user:dev-user' })
    expect(tree.some((p) => p.id === homeId), 'home absent from the tree').toBe(false)
    expect(tree.some((p) => p.id === other.id), 'regular pages still listed').toBe(true)
  })

  it('refuses creating or moving pages under the home, and moving the home (400)', async () => {
    const other = (await listPages(db, fgaClient, { spaceId, subject: 'user:dev-user' })).find((p) => p.title === 'regular')!
    await expect(createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'x', parentId: homeId }))
      .rejects.toMatchObject({ statusCode: 400 })
    await expect(movePage(db, fgaClient, driver, { pageId: other.id, userId: 'dev-user', parentId: homeId, afterId: null }))
      .rejects.toMatchObject({ statusCode: 400 })
    await expect(movePage(db, fgaClient, driver, { pageId: homeId, userId: 'dev-user', parentId: other.id, afterId: null }))
      .rejects.toMatchObject({ statusCode: 400 })
  })

  it('exports the home as `_home.md` at the archive root', async () => {
    await admin`UPDATE pages SET published_md = ${'# Welcome home'} WHERE id = ${homeId}`
    const result = await buildSpaceExport(db, fgaClient, storage, { userId: 'dev-user', spaceId })
    expect(result).toBeTruthy()
    const files = unzipSync(result!.body)
    expect(files['_home.md'], '_home.md missing').toBeTruthy()
    expect(strFromU8(files['_home.md']!)).toContain('Welcome home')
    const manifest = JSON.parse(strFromU8(files['manifest.json']!)) as { homes?: { spaceDir: string; oldId: string }[]; pages: { dir: string }[] }
    expect(manifest.homes).toEqual([{ spaceDir: '', oldId: homeId }])
    // the home has no page directory of its own
    expect(Object.keys(files).some((f) => f !== '_home.md' && f.endsWith('/index.md') && strFromU8(files[f]!).includes('Welcome home'))).toBe(false)
  })

  it('imports `_home.md` as the home only when the space has none', async () => {
    const exported = await buildSpaceExport(db, fgaClient, storage, { userId: 'dev-user', spaceId })
    // target A: fresh space with no home → pointer restored
    const freshA = await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `spacehome-a-${Date.now().toString(36)}` })
    const reportA = await importArchive({ db, fga: fgaClient, storage, driver }, exported!.body, { tenantId: TENANT, spaceId: freshA.id, userId: 'dev-user', plan: 'free' })
    expect(reportA.pagesCreated).toBeGreaterThanOrEqual(2) // home + regular
    const [ptrA] = await admin`SELECT home_page_id FROM spaces WHERE id = ${freshA.id}`
    expect(ptrA!.home_page_id, 'pointer restored from the archive').toBeTruthy()
    // target B: a space that already has a home is never overwritten, and the archive home lands as a regular page
    const freshB = await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `spacehome-b-${Date.now().toString(36)}` })
    const bHome = await createSpaceHome(db, fgaClient, driver, { tenantId: TENANT, spaceId: freshB.id, userId: 'dev-user' })
    await importArchive({ db, fga: fgaClient, storage, driver }, exported!.body, { tenantId: TENANT, spaceId: freshB.id, userId: 'dev-user', plan: 'free' })
    const [ptrB] = await admin`SELECT home_page_id FROM spaces WHERE id = ${freshB.id}`
    expect(ptrB!.home_page_id, 'existing home should be kept').toBe(bHome.id)
    // clean up both spaces
    for (const sid of [freshA.id, freshB.id]) {
      const rows = await admin`SELECT id FROM pages WHERE space_id = ${sid}`
      for (const r of rows) { await deleteObjectTuples(fgaClient, `page:${r.id}`).catch(() => {}); await admin`DELETE FROM search_outbox WHERE page_id = ${r.id}`.catch(() => {}) }
      await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId: sid, userId: 'dev-user' }).catch(() => {})
    }
  })

  it('clears the pointer when the home is deleted', async () => {
    await deletePage(db, fgaClient, driver, { pageId: homeId, userId: 'dev-user' })
    const [row] = await admin`SELECT home_page_id FROM spaces WHERE id = ${spaceId}`
    expect(row!.home_page_id).toBeNull()
  })
})

describe('stored home title', () => {
  let sid: string
  let hid: string
  let prevLang: string | null = null

  beforeAll(async () => {
    const [row] = await admin`SELECT default_lang FROM tenant_settings LIMIT 1`
    prevLang = (row?.default_lang as string | undefined) ?? null
  })
  afterAll(async () => {
    await admin`UPDATE tenant_settings SET default_lang = ${prevLang}`.catch(() => {})
    if (sid) {
      const rows = await admin`SELECT id FROM pages WHERE space_id = ${sid}`
      for (const r of rows) { await deleteObjectTuples(fgaClient, `page:${r.id}`).catch(() => {}); await admin`DELETE FROM search_outbox WHERE page_id = ${r.id}`.catch(() => {}) }
      await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId: sid, userId: 'dev-user' }).catch(() => {})
    }
  })

  it('stores the space name as the title in every language', async () => {
    // The "Home" label is applied at display time in the viewer's language.
    await admin`INSERT INTO tenant_settings (tenant_id, default_lang) VALUES (${TENANT}, 'ja')
      ON CONFLICT (tenant_id) DO UPDATE SET default_lang = 'ja'`
    const jaName = `spacehomet-ja-${Date.now().toString(36)}`
    sid = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: jaName })).id
    hid = (await createSpaceHome(db, fgaClient, driver, { tenantId: TENANT, spaceId: sid, userId: 'dev-user' })).id
    const [ja] = await admin`SELECT title FROM pages WHERE id = ${hid}`
    expect(ja!.title).toBe(jaName) // no suffix under default_lang=ja
    await admin`UPDATE tenant_settings SET default_lang = 'en'`
    const enName = `spacehomet-en-${Date.now().toString(36)}`
    const sid2 = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: enName })).id
    const hid2 = (await createSpaceHome(db, fgaClient, driver, { tenantId: TENANT, spaceId: sid2, userId: 'dev-user' })).id
    const [en] = await admin`SELECT title FROM pages WHERE id = ${hid2}`
    expect(en!.title).toBe(enName) // no suffix under en
    const rows = await admin`SELECT id FROM pages WHERE space_id = ${sid2}`
    for (const r of rows) { await deleteObjectTuples(fgaClient, `page:${r.id}`).catch(() => {}); await admin`DELETE FROM search_outbox WHERE page_id = ${r.id}`.catch(() => {}) }
    await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId: sid2, userId: 'dev-user' }).catch(() => {})
  })

  it('refuses a PATCH of the home title (400)', async () => {
    await expect(updatePage(db, fgaClient, driver, { pageId: hid, userId: 'dev-user', title: 'sneaky rename' }))
      .rejects.toMatchObject({ statusCode: 400 })
    const [row] = await admin`SELECT title FROM pages WHERE id = ${hid}`
    expect(row!.title).not.toContain('のホーム') // unchanged
  })

  it('renames the home with the space in the same transaction', async () => {
    const nextName = `spacehomet-renamed-${Date.now().toString(36)}`
    await updateSpace(db, fgaClient, { spaceId: sid, userId: 'dev-user', name: nextName, driver })
    const [row] = await admin`SELECT title FROM pages WHERE id = ${hid}`
    expect(row!.title).toBe(nextName) // follows the rename
  })
})

// /spaces/:id/info returns homePageId to share-link guests only if they can view the home: null for
// an unpublished home, the id for a published one, on view and edit links alike.
describe('guest space info home pointer', () => {
  let app: FastifyInstance
  let sid: string
  let hid: string
  const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 3600 }
  const dev = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }
  let seq = 0
  const anon = () => `anon:${(Date.now() + seq++).toString(16).slice(-12).padStart(12, '0')}`

  const spaceTok = async (capability: 'view' | 'edit') => {
    const r = await app.inject({ method: 'POST', url: '/share-links', headers: dev, payload: { resource: { type: 'space', id: sid }, capability, expiresInSeconds: null } })
    expect(r.statusCode, r.body).toBe(201)
    return mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: (r.json() as { id: string }).id, resource: { type: 'space', id: sid }, capability, anonId: anon() })
  }
  const infoAs = async (token: string) =>
    app.inject({ method: 'GET', url: `/spaces/${sid}/info`, headers: { host: 'dev.localhost', authorization: `Bearer ${token}` } })

  beforeAll(async () => {
    app = await buildApp()
    await app.ready()
    sid = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `spacehomeg-${Date.now().toString(36)}` })).id
    hid = (await createSpaceHome(db, fgaClient, driver, { tenantId: TENANT, spaceId: sid, userId: 'dev-user' })).id
  }, 60_000)
  afterAll(async () => {
    await app.close()
    const rows = await admin`SELECT id FROM pages WHERE space_id = ${sid}`
    for (const r of rows) { await deleteObjectTuples(fgaClient, `page:${r.id}`).catch(() => {}); await admin`DELETE FROM search_outbox WHERE page_id = ${r.id}`.catch(() => {}) }
    await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId: sid, userId: 'dev-user' }).catch(() => {})
  }, 60_000)

  it('returns null for an unpublished home on view and edit links', async () => {
    for (const cap of ['view', 'edit'] as const) {
      const res = await infoAs(await spaceTok(cap))
      expect(res.statusCode, res.body).toBe(200)
      expect((res.json() as { homePageId: string | null }).homePageId, `${cap} link`).toBeNull()
    }
  })

  it('returns a published home\'s id to guests and members', async () => {
    const pub = await app.inject({ method: 'POST', url: `/pages/${hid}/publish`, headers: dev, payload: {} })
    expect(pub.statusCode, pub.body).toBe(200)
    for (const cap of ['view', 'edit'] as const) {
      const res = await infoAs(await spaceTok(cap))
      expect(res.statusCode).toBe(200)
      expect((res.json() as { homePageId: string | null }).homePageId, `${cap} link`).toBe(hid)
    }
    const member = await app.inject({ method: 'GET', url: `/spaces/${sid}/info`, headers: dev })
    expect((member.json() as { homePageId: string | null }).homePageId).toBe(hid)
  })
})

// Migration 077: older homes stored a localized suffix in `pages.title`. The migration resets the title
// to the space name and enqueues a reindex. Tested by replaying it on a deliberately altered row.
describe('migration 077 normalises legacy home titles', () => {
  let mSpaceId: string
  beforeAll(async () => {
    mSpaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `spacehomem-${Date.now().toString(36)}` })).id
  }, 60_000)
  afterAll(async () => {
    await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId: mSpaceId, userId: 'dev-user' }).catch(() => {})
  }, 60_000)

  it('resets suffixed and outdated home titles and enqueues a reindex', async () => {
    const created = await createSpaceHome(db, fgaClient, driver, { tenantId: TENANT, spaceId: mSpaceId, userId: 'dev-user' })
    cleanupPages.push(created.id)
    const [{ name: spaceName }] = await admin<[{ name: string }]>`SELECT name FROM spaces WHERE id = ${mSpaceId}`
    // publish so the row is indexed (the reindex is only enqueued for published homes)
    await publishPage(db, fgaClient, driver, storage, { pageId: created.id, subject: 'user:dev-user', createdBy: 'user:dev-user' })
    // give it a legacy title
    await admin`UPDATE pages SET title = ${`${spaceName}のホーム`} WHERE id = ${created.id}`
    await admin`DELETE FROM search_outbox WHERE page_id = ${created.id}`

    const sqlText = await readFile(new URL('../../../../infra/db/migrations/077_home_title_backfill.sql', import.meta.url), 'utf8')
    await admin.unsafe(sqlText)

    const [after] = await admin<[{ title: string }]>`SELECT title FROM pages WHERE id = ${created.id}`
    expect(after.title, 'title should be the space name').toBe(spaceName)
    const [{ n }] = await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM search_outbox WHERE page_id = ${created.id} AND operation = 'upsert'`
    expect(n, 'reindex should be enqueued').toBeGreaterThan(0)

    // Running again changes nothing.
    await admin.unsafe(sqlText)
    const [again] = await admin<[{ title: string }]>`SELECT title FROM pages WHERE id = ${created.id}`
    expect(again.title).toBe(spaceName)

    // A home that kept an old space name after a rename is reset too.
    await admin`UPDATE pages SET title = 'stale-drifted-name' WHERE id = ${created.id}`
    await admin.unsafe(sqlText)
    const [drift] = await admin<[{ title: string }]>`SELECT title FROM pages WHERE id = ${created.id}`
    expect(drift.title).toBe(spaceName)
  })
})
