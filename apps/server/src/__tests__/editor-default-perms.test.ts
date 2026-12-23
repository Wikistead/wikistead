// Built-in editor defaults: editors may trash, restore and issue share links up to their own level,
// but not purge, grant members or link spaces. Viewers may do neither, and grants stay in one tenant.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { fgaClient, check, writeTuples, deleteTuples } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, getPage, grantPageAccess, trashPage, restorePage, permanentlyDeletePage, listSpaceTrash } from '../routes/pages.js'
import { createShareLink, listShareLinks, revokeShareLink } from '../routes/share-links.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)

const EDITOR = 'edperms-editor'
const VIEWER = 'edperms-viewer'

let tenant: Tenant
let acme: Tenant
let db: TenantDb
let acmeDb: TenantDb
let spaceId: string
let acmeSpaceId: string
const ids: string[] = []
const acmeIds: string[] = []
const extraTuples: { user: string; relation: string; object: string }[] = []

const P = (id: string) => ({ type: 'page' as const, id })

async function publishShape(id: string, sid: string): Promise<void> {
  const t = [
    { user: `space:${sid}`, relation: 'space', object: `page:${id}` },
    { user: 'user:*', relation: 'published', object: `page:${id}` },
    { user: 'share_link:*', relation: 'published', object: `page:${id}` },
  ]
  await writeTuples(fgaClient, t)
  extraTuples.push(...t)
}

async function mkPage(title: string, parentId?: string): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title, parentId })
  ids.push(p.id)
  await adminPool`UPDATE pages SET published_md = 'body', published_at = now() WHERE id = ${p.id}`
  await publishShape(p.id, spaceId)
  return p.id
}

const status = (p: Promise<unknown>) => p.then(() => 200, (e: { statusCode?: number }) => e.statusCode ?? 500)

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  acme = (await registry.findBySlug('acme'))!
  db = await acquireTenantDb(tenant)
  acmeDb = await acquireTenantDb(acme)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'edperms' })).id
  acmeSpaceId = (await createSpace(acmeDb, fgaClient, { tenantId: acme.id, userId: 'acme-admin', plan: acme.plan, name: 'edperms-acme' })).id
  // The built-in editor and viewer roles, written as the grant path writes them.
  const grants = [
    { user: `user:${EDITOR}`, relation: 'editor_member', object: `space:${spaceId}` },
    { user: `user:${VIEWER}`, relation: 'viewer', object: `space:${spaceId}` },
  ]
  await writeTuples(fgaClient, grants)
  extraTuples.push(...grants)
}, 60_000)

afterAll(async () => {
  await deleteTuples(fgaClient, extraTuples).catch(() => {})
  for (const id of ids) await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  for (const id of acmeIds) await deletePage(acmeDb, fgaClient, driver, { pageId: id, userId: 'acme-admin' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(acmeDb, fgaClient, driver, { tenantId: acme.id, spaceId: acmeSpaceId, userId: 'acme-admin' }).catch(() => {})
  await db.release()
  await acmeDb.release()
  await pool.end()
  await adminPool.end()
}, 60_000)

describe('editor may trash and restore but not purge', () => {
  it('an editor trashes and restores but gets a 404 on purge', async () => {
    const page = await mkPage('E1 page')
    expect(await check(fgaClient, `user:${EDITOR}`, 'delete', P(page))).toBe(false) // delete stays admin-only
    expect(await check(fgaClient, `user:${EDITOR}`, 'trash', P(page))).toBe(true)

    await trashPage(db, fgaClient, driver, { pageId: page, userId: EDITOR })
    const [row] = await adminPool<[{ deleted_root_id: string | null }]>`SELECT deleted_root_id FROM pages WHERE id = ${page}`
    expect(row.deleted_root_id).toBe(page)

    const entries = await listSpaceTrash(db, fgaClient, { spaceId, userId: EDITOR })
    const mine = entries.find((e) => e.id === page)
    expect(mine).toBeDefined()
    expect(mine!.canPurge).toBe(false)
    const asManager = (await listSpaceTrash(db, fgaClient, { spaceId, userId: 'dev-user' })).find((e) => e.id === page)
    expect(asManager!.canPurge).toBe(true)

    expect(await status(permanentlyDeletePage(db, fgaClient, driver, { pageId: page, userId: EDITOR }))).toBe(404)

    await restorePage(db, fgaClient, driver, { pageId: page, userId: EDITOR })
    const [after] = await adminPool<[{ deleted_root_id: string | null }]>`SELECT deleted_root_id FROM pages WHERE id = ${page}`
    expect(after.deleted_root_id).toBeNull()
    expect(await check(fgaClient, `user:${EDITOR}`, 'edit', P(page))).toBe(true)
  })

  it('getPage reports canTrash / canShareLinks for the editor and neither for the viewer', async () => {
    const page = await mkPage('E1b flags')
    const ed = await getPage(db, fgaClient, { pageId: page, userId: EDITOR })
    expect(ed.canManage).toBe(false)
    expect(ed.canTrash).toBe(true)
    expect(ed.canShareLinks).toBe(true)
    const vw = await getPage(db, fgaClient, { pageId: page, userId: VIEWER })
    expect(vw.canTrash).toBe(false)
    expect(vw.canShareLinks).toBe(false)
  })

  it('an editor cannot trash a parent that would take an uneditable private child', async () => {
    const parent = await mkPage('E2 parent')
    const child = await mkPage('E2 private child', parent)
    const priv = [
      { user: 'user:*', relation: 'private', object: `page:${child}` },
      { user: 'share_link:*', relation: 'private', object: `page:${child}` },
    ]
    await writeTuples(fgaClient, priv)
    extraTuples.push(...priv)
    expect(await check(fgaClient, `user:${EDITOR}`, 'trash', P(child))).toBe(false)
    expect(await status(trashPage(db, fgaClient, driver, { pageId: parent, userId: EDITOR }))).toBe(403)
    const rows = await adminPool<{ id: string; deleted_root_id: string | null }[]>`SELECT id, deleted_root_id FROM pages WHERE id IN (${parent}, ${child})`
    expect(rows.every((r) => r.deleted_root_id === null)).toBe(true)
  })

  it('a viewer can neither trash nor restore', async () => {
    const page = await mkPage('E3 page')
    expect(await status(trashPage(db, fgaClient, driver, { pageId: page, userId: VIEWER }))).toBe(403)
    await trashPage(db, fgaClient, driver, { pageId: page, userId: 'dev-user' })
    expect(await status(restorePage(db, fgaClient, driver, { pageId: page, userId: VIEWER }))).toBe(404)
    expect((await listSpaceTrash(db, fgaClient, { spaceId, userId: VIEWER })).some((e) => e.id === page)).toBe(false)
  })
})

describe('editor share links', () => {
  it('an editor issues, lists and revokes view and edit page links', async () => {
    const page = await mkPage('S1 page')
    for (const capability of ['view', 'edit'] as const) {
      const link = await createShareLink(db, fgaClient, {
        tenantId: tenant.id, plan: tenant.plan, userId: EDITOR, resource: P(page), capability, expiresInSeconds: null,
      })
      expect(link.capability).toBe(capability)
      const listed = await listShareLinks(db, fgaClient, { resource: P(page), userId: EDITOR })
      expect(listed.links.some((l) => l.id === link.id)).toBe(true)
      await revokeShareLink(db, fgaClient, { id: link.id, userId: EDITOR, tenantId: tenant.id })
    }
  })

  it('no space link or member grant', async () => {
    const page = await mkPage('S2 page')
    for (const capability of ['view', 'edit'] as const) {
      expect(await status(createShareLink(db, fgaClient, {
        tenantId: tenant.id, plan: tenant.plan, userId: EDITOR, resource: { type: 'space', id: spaceId }, capability, expiresInSeconds: null,
      }))).toBe(403)
    }
    expect(await check(fgaClient, `user:${EDITOR}`, 'share', P(page))).toBe(false)
    expect(await status(grantPageAccess(db, fgaClient, driver, { pageId: page, tenantId: tenant.id, userId: EDITOR, grantee: 'user:edperms-other', relation: 'edit' }))).toBe(403)
  })

  it('an editor who loses edit on a frozen page cannot issue links', async () => {
    const page = await mkPage('S3 frozen')
    const frozen = [
      { user: 'user:*', relation: 'frozen', object: `page:${page}` },
      { user: 'share_link:*', relation: 'frozen', object: `page:${page}` },
    ]
    await writeTuples(fgaClient, frozen)
    extraTuples.push(...frozen)
    expect(await status(createShareLink(db, fgaClient, {
      tenantId: tenant.id, plan: tenant.plan, userId: EDITOR, resource: P(page), capability: 'view', expiresInSeconds: null,
    }))).toBe(403)
    expect(await status(trashPage(db, fgaClient, driver, { pageId: page, userId: EDITOR }))).toBe(403)
  })

  it('a viewer issues no link at all', async () => {
    const page = await mkPage('S4 page')
    for (const capability of ['view', 'edit'] as const) {
      expect(await status(createShareLink(db, fgaClient, {
        tenantId: tenant.id, plan: tenant.plan, userId: VIEWER, resource: P(page), capability, expiresInSeconds: null,
      }))).toBe(403)
    }
    expect(await status(listShareLinks(db, fgaClient, { resource: P(page), userId: VIEWER }))).toBe(403)
  })
})

describe('editor defaults across tenants', () => {
  it("a grant in one tenant does not reach another", async () => {
    const p = await createPage(acmeDb, fgaClient, driver, { tenantId: acme.id, spaceId: acmeSpaceId, userId: 'acme-admin', title: 'acme page' })
    acmeIds.push(p.id)
    await adminPool`UPDATE pages SET published_md = 'body', published_at = now() WHERE id = ${p.id}`
    await publishShape(p.id, acmeSpaceId)
    for (const verb of ['trash', 'linkShare', 'delete', 'share'] as const) {
      expect(await check(fgaClient, `user:${EDITOR}`, verb, P(p.id)), verb).toBe(false)
    }
    expect(await status(trashPage(acmeDb, fgaClient, driver, { pageId: p.id, userId: EDITOR }))).toBe(403)
    expect(await status(createShareLink(acmeDb, fgaClient, {
      tenantId: acme.id, plan: acme.plan, userId: EDITOR, resource: P(p.id), capability: 'view', expiresInSeconds: null,
    }))).toBe(403)
  })
})
