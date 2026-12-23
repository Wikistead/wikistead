// The lazy tree (`listBranch` and `paintTree`) must set `private` and `frozen` on pages, as listPages
// does. Otherwise the sidebar's lock and frozen badges can never render.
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
import { createPage, deletePage, setPagePrivate, setPageFrozen, listBranch, paintTree } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
const SUBJ = 'user:dev-user'

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
let spaceId: string
let plainId: string
let privateId: string
let frozenId: string

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  app = await buildApp(); await app.ready()
  const space = await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `treebadges-space-${STAMP}`,
  })
  spaceId = space.id
  const mk = (title: string) => createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId, userId: 'dev-user', title, parentId: null,
  }).then((p) => p.id)
  plainId = await mk(`treebadges-plain-${STAMP}`)
  privateId = await mk(`treebadges-private-${STAMP}`)
  frozenId = await mk(`treebadges-frozen-${STAMP}`)
  await setPagePrivate(db, fgaClient, driver, { pageId: privateId, tenantId: tenant.id, userId: 'dev-user' })
  await setPageFrozen(db, fgaClient, { pageId: frozenId, tenantId: tenant.id, userId: 'dev-user', level: 'full' })
}, 300_000)

afterAll(async () => {
  for (const id of [plainId, privateId, frozenId]) {
    await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  }
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await app.close()
  await app.valkey.quit().catch(() => {})
  await db.release()
  await pool.end({ timeout: 5 })
  await admin.end()
}, 300_000)

describe('listBranch private and frozen badges', () => {
  it('sets private on a private page and not on its sibling', async () => {
    const { pages } = await listBranch(db, fgaClient, { spaceId, parentId: null, subject: SUBJ })
    const priv = pages.find((p) => p.id === privateId)
    const plain = pages.find((p) => p.id === plainId)
    expect(priv, 'private page should be listed').toBeTruthy()
    expect(priv!.private, 'private flag').toBe(true)
    expect(plain, 'sibling should be listed').toBeTruthy()
    expect(plain!.private, 'sibling should not be private').not.toBe(true)
  }, 300_000)

  it('sets frozen on a frozen page and null on its sibling', async () => {
    const { pages } = await listBranch(db, fgaClient, { spaceId, parentId: null, subject: SUBJ })
    const frozen = pages.find((p) => p.id === frozenId)
    const plain = pages.find((p) => p.id === plainId)
    expect(frozen!.frozen, 'frozen flag').toBe('full')
    expect(plain!.frozen ?? null, 'sibling should not be frozen').toBeNull()
  }, 300_000)

  it('sets the same badges on paintTree\'s root branch', async () => {
    const { branches } = await paintTree(db, fgaClient, { spaceId, subject: SUBJ })
    const root = branches.find((b) => b.parentId === null)!
    const priv = root.pages.find((p) => p.id === privateId)
    const frozen = root.pages.find((p) => p.id === frozenId)
    expect(priv!.private).toBe(true)
    expect(frozen!.frozen).toBe('full')
  }, 300_000)

  it('returns the same badges over HTTP', async () => {
    const res = await app.inject({ method: 'GET', url: `/spaces/${spaceId}/pages/branch`, headers: H })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { pages: { id: string; private?: boolean; frozen?: string | null }[] }
    const priv = body.pages.find((p) => p.id === privateId)
    expect(priv?.private, `response: ${JSON.stringify(priv)}`).toBe(true)
  }, 300_000)
})
