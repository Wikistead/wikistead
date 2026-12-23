import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace, setSpacePublic, unsetSpacePublic, listAdminPublicPages } from '../routes/spaces.js'
import { createPage, setPagePublic, unsetPagePublic } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const driver = new LogicalSearchDriver()
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'team', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const MEMBER = `pubpg-member-${STAMP}`
const MANAGER = `pubpg-manager-${STAMP}`
const TITLE_A = `pubpg-a-own-${STAMP}`
const TITLE_B = `pubpg-b-own-${STAMP}`

let app: FastifyInstance
let a: PrivateTenant, b: PrivateTenant, dbA: TenantDb, dbB: TenantDb
let spaceA: string, pubSpaceA: string, spaceB: string
let ownA: string, plainA: string, viaSpaceA: string, trashedA: string, ownB: string
const pages: [TenantDb, string][] = []

const session = async (tenantId: string, slug: string, sub: string) => ({
  host: `${slug}.localhost`,
  cookie: `${SESSION_COOKIE}=${await createSession(valkey, { tenantId, sub, role: 'member' })}`,
})
const managerTuple = () => ({ user: `user:${MANAGER}`, relation: 'manager', object: `space:${spaceA}` })

async function publishedPage(db: TenantDb, tenantId: string, spaceId: string, title: string): Promise<string> {
  const id = (await createPage(db, fgaClient, driver, { tenantId, spaceId, userId: 'dev-user', title })).id
  await admin`UPDATE pages SET published_at = now() WHERE id = ${id}`
  pages.push([db, id])
  return id
}

beforeAll(async () => {
  await driver.ensureIndex()
  a = await privateTenant(admin, 'tpubpga', { plan: 'team' })
  b = await privateTenant(admin, 'tpubpgb', { plan: 'team' })
  dbA = await acquireTenantDb(asTenant(a.id))
  dbB = await acquireTenantDb(asTenant(b.id))
  spaceA = (await createSpace(dbA, fgaClient, { tenantId: a.id, userId: 'dev-user', plan: 'team', name: `pubpg-a-${STAMP}` })).id
  pubSpaceA = (await createSpace(dbA, fgaClient, { tenantId: a.id, userId: 'dev-user', plan: 'team', name: `pubpg-a-pub-${STAMP}` })).id
  spaceB = (await createSpace(dbB, fgaClient, { tenantId: b.id, userId: 'dev-user', plan: 'team', name: `pubpg-b-${STAMP}` })).id
  ownA = await publishedPage(dbA, a.id, spaceA, TITLE_A)
  plainA = await publishedPage(dbA, a.id, spaceA, `pubpg-a-plain-${STAMP}`)
  viaSpaceA = await publishedPage(dbA, a.id, pubSpaceA, `pubpg-a-via-space-${STAMP}`)
  trashedA = await publishedPage(dbA, a.id, spaceA, `pubpg-a-trashed-${STAMP}`)
  ownB = await publishedPage(dbB, b.id, spaceB, TITLE_B)
  await setPagePublic(dbA, fgaClient, driver, { pageId: ownA, tenantId: a.id, userId: 'dev-user' })
  await setPagePublic(dbA, fgaClient, driver, { pageId: trashedA, tenantId: a.id, userId: 'dev-user' })
  await admin`UPDATE pages SET deleted_at = now() WHERE id = ${trashedA}`
  await setSpacePublic(dbA, fgaClient, driver, { spaceId: pubSpaceA, tenantId: a.id, userId: 'dev-user' })
  await setPagePublic(dbB, fgaClient, driver, { pageId: ownB, tenantId: b.id, userId: 'dev-user' })
  await seatMembers(admin, a.id, [MEMBER, MANAGER])
  await ensureMembers(a.id, [MEMBER, MANAGER])
  await writeTuples(fgaClient, [managerTuple()])
  app = await buildApp()
  await app.ready()
}, 180_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [managerTuple()]).catch(() => {})
  await deleteTuples(fgaClient, memberTuples(a.id, [MEMBER, MANAGER])).catch(() => {})
  await unseatMembers(admin, a.id, [MEMBER, MANAGER]).catch(() => {})
  await admin`UPDATE pages SET deleted_at = NULL WHERE id = ${trashedA}`.catch(() => {})
  for (const [db, id] of pages) {
    const tenantId = db === dbA ? a.id : b.id
    await unsetPagePublic(db, fgaClient, driver, { pageId: id, tenantId, userId: 'dev-user' }).catch(() => {})
    await driver.deleteDoc(id).catch(() => {})
    await admin`DELETE FROM search_outbox WHERE page_id = ${id}`.catch(() => {})
  }
  await unsetSpacePublic(dbA, fgaClient, driver, { spaceId: pubSpaceA, tenantId: a.id, userId: 'dev-user' }).catch(() => {})
  for (const [db, tenantId, spaceId] of [[dbA, a.id, spaceA], [dbA, a.id, pubSpaceA], [dbB, b.id, spaceB]] as const) {
    await deleteSpace(db, fgaClient, driver, { tenantId, spaceId, userId: 'dev-user' }).catch(() => {})
  }
  await app.close()
  await a.dispose(); await b.dispose()
  await dbA.release(); await dbB.release()
  valkey.disconnect(); await admin.end(); await pool.end()
}, 180_000)

type Row = { id: string; title: string; spaceId: string; spaceName: string }

describe('GET /admin/public-pages', () => {
  it('lists the page made public on its own, with its space, and nothing else', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/public-pages', headers: a.AUTH })
    expect(res.statusCode, res.body).toBe(200)
    const rows = (res.json() as { pages: Row[] }).pages
    const ids = rows.map((p) => p.id)
    expect(ids).toContain(ownA)
    expect(rows.find((p) => p.id === ownA)).toMatchObject({ title: TITLE_A, spaceId: spaceA })
    expect(ids, 'published but not public').not.toContain(plainA)
    expect(ids, 'public only through its space').not.toContain(viaSpaceA)
    expect(ids, 'a trashed page is not served').not.toContain(trashedA)
  }, 60_000)

  it('never lists another workspace\'s public page', async () => {
    const fromB = await app.inject({ method: 'GET', url: '/admin/public-pages', headers: b.AUTH })
    expect(fromB.statusCode, fromB.body).toBe(200)
    expect(fromB.body).toContain(ownB)
    expect(fromB.body).not.toContain(ownA)
    const fromA = await app.inject({ method: 'GET', url: '/admin/public-pages', headers: a.AUTH })
    expect(fromA.body).not.toContain(ownB)
    expect(fromA.body).not.toContain(TITLE_B)
  }, 60_000)

  it('answers a non-admin member with a 404 that names nothing', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/public-pages', headers: await session(a.id, a.slug, MEMBER) })
    expect(res.statusCode).toBe(404)
    expect(res.body).not.toContain(ownA)
    expect(res.body).not.toContain(TITLE_A)
  }, 60_000)

  it('answers the manager of the page\'s space with the same 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/public-pages', headers: await session(a.id, a.slug, MANAGER) })
    expect(res.statusCode).toBe(404)
    expect(res.body).not.toContain(ownA)
  }, 60_000)

  it('refuses an admin of one workspace on another workspace\'s list', async () => {
    const seat = { user: 'user:dev-user', relation: 'admin', object: `tenant:${b.id}` }
    await deleteTuples(fgaClient, [seat])
    try {
      await expect(listAdminPublicPages(dbB, fgaClient, { tenantId: b.id, userId: 'dev-user' }))
        .rejects.toMatchObject({ statusCode: 404 })
    } finally {
      await writeTuples(fgaClient, [seat])
    }
  })

  it('reports whether the list was truncated at the cap', async () => {
    const full = await app.inject({ method: 'GET', url: '/admin/public-pages', headers: a.AUTH })
    expect((full.json() as { truncated: boolean }).truncated, 'one public page is far under the cap').toBe(false)
    await setPagePublic(dbA, fgaClient, driver, { pageId: plainA, tenantId: a.id, userId: 'dev-user' })
    try {
      const cut = await listAdminPublicPages(dbA, fgaClient, { tenantId: a.id, userId: 'dev-user', limit: 1 })
      expect(cut.pages).toHaveLength(1)
      expect(cut.truncated).toBe(true)
      const exact = await listAdminPublicPages(dbA, fgaClient, { tenantId: a.id, userId: 'dev-user', limit: 2 })
      expect(exact.pages).toHaveLength(2)
      expect(exact.truncated, 'exactly at the cap is not cut').toBe(false)
    } finally {
      await unsetPagePublic(dbA, fgaClient, driver, { pageId: plainA, tenantId: a.id, userId: 'dev-user' })
    }
  })

  it('drops a page as soon as it is taken off the web', async () => {
    await unsetPagePublic(dbA, fgaClient, driver, { pageId: ownA, tenantId: a.id, userId: 'dev-user' })
    try {
      const after = await listAdminPublicPages(dbA, fgaClient, { tenantId: a.id, userId: 'dev-user' })
      expect(after.pages.map((p) => p.id)).not.toContain(ownA)
    } finally {
      await setPagePublic(dbA, fgaClient, driver, { pageId: ownA, tenantId: a.id, userId: 'dev-user' })
    }
    const back = await listAdminPublicPages(dbA, fgaClient, { tenantId: a.id, userId: 'dev-user' })
    expect(back.pages.map((p) => p.id)).toContain(ownA)
  })
})
