import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, deleteTuples, writeTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { buildApp } from '../app.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage } from '../routes/pages.js'
import { MENTION_CANDIDATE_SCAN, MENTION_RESULT_LIMIT } from '../routes/comments.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
// Kept small: seated rows count against seat caps and survive a killed run.
const N = 6
const SUBS = Array.from({ length: N }, (_, i) => `mentiondir-${STAMP}-${String(i).padStart(2, '0')}`)
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }

let tenant: Tenant, db: TenantDb, app: FastifyInstance
let space: string, pageId: string

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  app = await buildApp(); await app.ready()
  space = (await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `mentiondir-${STAMP}`,
  })).id
  pageId = (await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId: space, userId: 'dev-user', title: `mentiondir-page-${STAMP}`, parentId: null,
  })).id
  await seatMembers(admin, tenant.id, SUBS)
  await ensureMembers(tenant.id, SUBS)
  // Distinct display names so the server-side match has something to match ON…
  for (const [i, sub] of SUBS.entries()) {
    await admin`UPDATE members SET display_name = ${`MentionDir ${STAMP} ${i}`} WHERE tenant_id = ${tenant.id} AND sub = ${sub}`
  }
  // A direct view grant on the page, or the view check removes all of them.
  await writeTuples(fgaClient, SUBS.map((sub) => ({ user: `user:${sub}`, relation: 'view_direct', object: `page:${pageId}` })))
}, 300_000)

afterAll(async () => {
  await deletePage(db, fgaClient, driver, { pageId, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: space, userId: 'dev-user' }).catch(() => {})
  await deleteTuples(fgaClient, SUBS.map((sub) => ({ user: `user:${sub}`, relation: 'view_direct', object: `page:${pageId}` }))).catch(() => {})
  await deleteTuples(fgaClient, memberTuples(tenant.id, SUBS)).catch(() => {})
  await unseatMembers(admin, tenant.id, SUBS).catch(() => {})
  await app.close(); await app.valkey.quit().catch(() => {})
  await db.release(); await pool.end({ timeout: 5 }); await admin.end()
}, 300_000)

const ask = (q?: string) =>
  app.inject({
    method: 'GET',
    url: `/pages/${pageId}/mentionable${q ? `?q=${encodeURIComponent(q)}` : ''}`,
    headers: H,
  })

describe('the mention directory is filtered by the server, and bounded', () => {
  it('the answer never exceeds the result limit', async () => {
    const res = await ask()
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { members: unknown[] }
    expect(body.members.length).toBeLessThanOrEqual(MENTION_RESULT_LIMIT)
  }, 300_000)

  it('the server matches, so a query narrows the answer', async () => {
    // The whole roster must not be sent to the browser.
    const one = await ask(`MentionDir ${STAMP} 3`)
    expect(one.statusCode, one.body).toBe(200)
    const names = (one.json() as { members: { displayName: string | null; sub: string }[] }).members
    expect(names.length, 'the server returned more than the query asked for').toBeLessThanOrEqual(2)
    expect(names.some((m) => m.sub === SUBS[3]), 'the matching member is missing').toBe(true)
    expect(names.some((m) => m.sub === SUBS[0]), 'filter not applied')
      .toBe(false)
  }, 300_000)

  it('a query matching nobody returns nothing', async () => {
    // An unmatched term must not fall through to an unfiltered query.
    const none = await ask(`mentiondir-no-such-person-${STAMP}`)
    expect((none.json() as { members: unknown[] }).members).toEqual([])
  }, 300_000)

  it('the scan is wider than the result limit', async () => {
    // Members who cannot view the page are removed afterwards, so the query fetches more than it returns.
    expect(MENTION_CANDIDATE_SCAN).toBeGreaterThan(MENTION_RESULT_LIMIT)
  }, 300_000)

  it('validating typed mentions is not capped', async () => {
    // Checked through the comment route, since comparing constants would miss a capped notify path.
    const target = SUBS[N - 1]!
    const name = `MentionDir ${STAMP} ${N - 1}`.replace(/\s/g, '')
    const res = await app.inject({
      method: 'POST', url: `/pages/${pageId}/comments`, headers: H,
      payload: { body: `hello @${name} please look`, mentions: [target] },
    })
    expect(res.statusCode, res.body).toBe(201)
    const [row] = await admin<{ n: number }[]>`
      SELECT count(*)::int AS n FROM notifications WHERE tenant_id = ${tenant.id} AND member_sub = ${target}`
    expect(row!.n, 'mention produced no notification').toBeGreaterThan(0)
  }, 300_000)
})
