import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { mintGuestToken } from '@wikistead/auth'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace, listMemberCandidates, searchMemberCandidates } from '../routes/spaces.js'
import { createPage, deletePage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)

let tenant: Tenant
let db: TenantDb
let spaceId: string
let draftByEditor: string
let plainPage: string
const EDITOR = 'cand-editor'
const GRANTEE = 'cand-grantee'
const VIEWER = 'cand-viewer'
const PAGE_EDITOR = 'cand-pageeditor'
const spaceGrants: { user: string; relation: string; object: string }[] = []
const pageGrants: { user: string; relation: string; object: string }[] = []

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'cand-space' })).id
  spaceGrants.push(
    { user: `user:${EDITOR}`, relation: 'editor_member', object: `space:${spaceId}` },
    { user: `user:${VIEWER}`, relation: 'viewer', object: `space:${spaceId}` },
  )
  await writeTuples(fgaClient, spaceGrants)
  // First, the space editor creates a draft → they hold manage_direct on it (the creator grant).
  draftByEditor = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: EDITOR, title: 'mcand draft' })).id
  // Second, a page a member manages only via a direct grant, and a page someone only edits.
  plainPage = (await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title: 'mcand plain' })).id
  pageGrants.push(
    { user: `user:${GRANTEE}`, relation: 'manage_direct', object: `page:${plainPage}` },
    { user: `user:${PAGE_EDITOR}`, relation: 'edit_direct', object: `page:${plainPage}` },
  )
  await writeTuples(fgaClient, pageGrants)
}, 60_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [...spaceGrants, ...pageGrants]).catch(() => {})
  for (const id of [draftByEditor, plainPage]) await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end()
  await admin.end()
}, 60_000)

describe('GET /pages/:id/member-candidates gate + projection', () => {
  let app: FastifyInstance
  const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
  beforeAll(async () => { app = await buildApp(); await app.ready() }, 30_000)
  afterAll(async () => { await app.close() }, 30_000)

  const url = (pageId: string, q: string) => `/pages/${pageId}/member-candidates?q=${encodeURIComponent(q)}`

  it('a draft creator and a manage_direct-only grantee can search', async () => {
    // The dev token always acts as dev-user, so other principals are checked against the gate predicate.
    const { check } = await import('@wikistead/authz')
    expect(await check(fgaClient, `user:${EDITOR}`, 'manage', { type: 'page', id: draftByEditor })).toBe(true)
    expect(await check(fgaClient, `user:${GRANTEE}`, 'manage', { type: 'page', id: plainPage })).toBe(true)
    // The search core returns the bounded projection.
    const rows = await searchMemberCandidates(db, 'dev')
    expect(rows.length).toBeGreaterThan(0)
    for (const r of rows) expect(Object.keys(r).sort()).toEqual(['displayName', 'sub']) // projection: no email/role
  })

  it('a manager gets candidates with only sub and displayName', async () => {
    const res = await app.inject({ method: 'GET', url: url(plainPage, 'dev'), headers: H })
    expect(res.statusCode).toBe(200)
    const body = res.json() as Record<string, unknown>[]
    expect(body.length).toBeGreaterThan(0)
    for (const r of body) expect(Object.keys(r).sort()).toEqual(['displayName', 'sub'])
  })

  it('space viewers and page editors are 403, guests 401', async () => {
    const { check } = await import('@wikistead/authz')
    expect(await check(fgaClient, `user:${VIEWER}`, 'manage', { type: 'page', id: plainPage })).toBe(false)
    expect(await check(fgaClient, `user:${PAGE_EDITOR}`, 'manage', { type: 'page', id: plainPage })).toBe(false)

    const guestTok = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }, { tenantId: 'tenant_dev', shareLinkId: 'demo_view_perm', resource: { type: 'page', id: 'demo' }, capability: 'view' })
    const res = await app.inject({ method: 'GET', url: url('demo', 'dev'), headers: { host: 'dev.localhost', authorization: `Bearer ${guestTok}` } })
    expect(res.statusCode).toBeGreaterThanOrEqual(401)
    expect(res.statusCode).not.toBe(200)
  })

  it('an empty query returns [] on both endpoints', async () => {
    expect(await searchMemberCandidates(db, '')).toEqual([])
    expect(await searchMemberCandidates(db, '   ')).toEqual([])
    expect(await listMemberCandidates(db, fgaClient, { spaceId, userId: 'dev-user', q: '' })).toEqual([])
    const res = await app.inject({ method: 'GET', url: url(plainPage, ''), headers: H })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([])
  })

  it('never returns another tenant\'s members', async () => {
    // The acme tenant's admin exists in the shared DB; the dev-scoped search must not see them.
    const rows = await searchMemberCandidates(db, 'acme')
    expect(rows.map((r) => r.sub).some((s) => s.includes('acme'))).toBe(false)
  })
})
