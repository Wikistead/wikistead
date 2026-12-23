// GET /admin/members/:sub/orphanable-draft-count, shown when removing a member. It counts only the
// drafts the removal would orphan, records every read, and returns 404 to non-admins and other tenants.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples, deleteTuples, writeTuples } from '@wikistead/authz'
import { onDomainEvent, type DomainEvent } from '@wikistead/events'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { LogicalSearchDriver } from '../search/index.js'
import { createPage } from '../routes/pages.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const driver = new LogicalSearchDriver()
const STAMP = Date.now().toString(36)
const AUTHOR = `odc2-author-${STAMP}` // the member being removed
const BYSTANDER = `odc2-bystander-${STAMP}` // a non-admin member who can view one draft
const ACME_ONLY = `odc2-acme-${STAMP}` // exists only in another tenant

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
let spaceId: string
let bystanderSid: string
const pageIds: string[] = []

const asAdmin = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
const asBystander = () => ({ host: 'dev.localhost', cookie: `${SESSION_COOKIE}=${bystanderSid}` })
const countUrl = (sub: string) => `/admin/members/${encodeURIComponent(sub)}/orphanable-draft-count`

/** A draft attributed to `by`, with its FGA grants replaced by exactly `grants`. */
async function draft(by: string, title: string, grants: { user: string; relation: string }[]): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title })
  pageIds.push(p.id)
  await admin`UPDATE pages SET created_by = ${by} WHERE id = ${p.id}`
  await deleteObjectTuples(fgaClient, `page:${p.id}`)
  if (grants.length) await writeTuples(fgaClient, grants.map((g) => ({ ...g, object: `page:${p.id}` })))
  return p.id
}
const onlyAuthor = () => [{ user: `user:${AUTHOR}`, relation: 'manage_direct' }]

beforeAll(async () => {
  await driver.ensureIndex()
  app = await buildApp()
  await app.ready()
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: 'free', name: `odc2-sp-${STAMP}` })).id
  await ensureMembers(tenant.id, [AUTHOR, BYSTANDER])
  await admin`INSERT INTO members (tenant_id, sub, role) VALUES (${tenant.id}, ${AUTHOR}, 'member'), (${tenant.id}, ${BYSTANDER}, 'member')
    ON CONFLICT (tenant_id, sub) DO NOTHING`
  await admin`INSERT INTO members (tenant_id, sub, role) VALUES ('tenant_acme', ${ACME_ONLY}, 'member') ON CONFLICT (tenant_id, sub) DO NOTHING`
  bystanderSid = await createSession(valkey, { tenantId: tenant.id, sub: BYSTANDER, role: 'member' })

  // Orphanable: only the author can reach these.
  await draft(AUTHOR, 'odc2-only-author-a', onlyAuthor())
  await draft(AUTHOR, 'odc2-only-author-b', onlyAuthor())
  // Not orphanable: another member can view it.
  await draft(AUTHOR, 'odc2-shared', [...onlyAuthor(), { user: `user:${BYSTANDER}`, relation: 'view_direct' }])
  // Not orphanable: it inherits from a space.
  await draft(AUTHOR, 'odc2-in-space', [...onlyAuthor(), { user: `space:${spaceId}`, relation: 'space' }])
  // Excluded: published, trashed or someone else's.
  const published = await draft(AUTHOR, 'odc2-published', onlyAuthor())
  await admin`UPDATE pages SET published_at = now() WHERE id = ${published}`
  const trashed = await draft(AUTHOR, 'odc2-trashed', onlyAuthor())
  await admin`UPDATE pages SET deleted_at = now() WHERE id = ${trashed}`
  await draft(BYSTANDER, 'odc2-bystanders-own', [{ user: `user:${BYSTANDER}`, relation: 'manage_direct' }])
}, 60_000)

afterAll(async () => {
  for (const id of pageIds) {
    await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
    await admin`DELETE FROM search_outbox WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${id}`.catch(() => {})
  }
  const targets = [AUTHOR, BYSTANDER, ACME_ONLY].map((s) => `member:${s}`)
  await admin`DELETE FROM audit_log WHERE tenant_id = ${tenant.id} AND target = ANY(${targets})`.catch(() => {})
  await admin`DELETE FROM audit_outbox WHERE tenant_id = ${tenant.id} AND target = ANY(${targets})`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${tenant.id} AND sub IN (${AUTHOR}, ${BYSTANDER})`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = 'tenant_acme' AND sub = ${ACME_ONLY}`.catch(() => {})
  await deleteTuples(fgaClient, memberTuples(tenant.id, [AUTHOR, BYSTANDER])).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await app.close()
  await valkey.quit()
  await admin.end()
  await pool.end()
}, 40_000)

async function withEvents<T>(fn: () => Promise<T>): Promise<{ result: T; seen: DomainEvent[] }> {
  const seen: DomainEvent[] = []
  const off = onDomainEvent((e) => { seen.push(e) })
  try { return { result: await fn(), seen } } finally { off() }
}
const countEvents = (seen: DomainEvent[]) => seen.filter((e) => e.type === 'orphan_draft.removal_count_viewed')

describe('counts what the removal would orphan', () => {
  it('counts author-only drafts, excluding shared, published, trashed and others\'', async () => {
    const res = await app.inject({ method: 'GET', url: countUrl(AUTHOR), headers: asAdmin })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json(), 'a count, and nothing else').toEqual({ count: 2 })
    expect(res.body).not.toContain('odc2-')
  })

  it('counts per member', async () => {
    const other = await app.inject({ method: 'GET', url: countUrl(BYSTANDER), headers: asAdmin })
    expect(other.statusCode).toBe(200)
    expect(other.json()).toEqual({ count: 1 })
  })
})

describe('every read is recorded', () => {
  it('audits orphan_draft.removal_count_viewed with actor, target and count each time', async () => {
    const { seen } = await withEvents(async () => {
      await app.inject({ method: 'GET', url: countUrl(AUTHOR), headers: asAdmin })
      await app.inject({ method: 'GET', url: countUrl(AUTHOR), headers: asAdmin })
    })
    const evs = countEvents(seen)
    expect(evs, 'one record per read').toHaveLength(2)
    for (const e of evs) {
      expect(e).toMatchObject({ tenantId: tenant.id, targetSub: AUTHOR, count: 2 })
      const actorId = (e as { actorId: string }).actorId
      expect(actorId, 'the actor is the admin, not the member').toBeTruthy()
      expect(actorId).not.toBe(AUTHOR)
    }
  })
})

describe('the gate', () => {
  it('a non-admin is refused with 404, and nothing is recorded', async () => {
    const { result: res, seen } = await withEvents(() => app.inject({ method: 'GET', url: countUrl(AUTHOR), headers: asBystander() }))
    expect(res.statusCode).toBe(404)
    expect(res.body).not.toMatch(/"count"\s*:/)
    expect(countEvents(seen)).toEqual([])
  })

  it('a member of another tenant gets 404 and nothing is recorded', async () => {
    const { result: res, seen } = await withEvents(() => app.inject({ method: 'GET', url: countUrl(ACME_ONLY), headers: asAdmin }))
    expect(res.statusCode).toBe(404)
    expect(res.body).not.toMatch(/"count"\s*:/)
    expect(countEvents(seen)).toEqual([])
  })

  it('an unknown sub is 404, not zero', async () => {
    const res = await app.inject({ method: 'GET', url: countUrl(`odc2-nobody-${STAMP}`), headers: asAdmin })
    expect(res.statusCode).toBe(404)
  })
})
