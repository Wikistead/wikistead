// Orphaned drafts are listed only through one audited route. An admin also sees the drafts they claimed
// and have not reassigned. There are no count routes, which would reveal live members' private drafts.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples, deleteTuples } from '@wikistead/authz'
import { onDomainEvent, type DomainEvent } from '@wikistead/events'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { LogicalSearchDriver } from '../search/index.js'
import { createPage } from '../routes/pages.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { claimOrphanDraft, listOrphanDrafts } from '../routes/orphan-drafts.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const driver = new LogicalSearchDriver()
const AUTHOR = 'odc-author' // a member who wrote drafts
const BYSTANDER = 'odc-bystander'  // a non-admin member
const ACME_ONLY = 'odc-acme-only'  // exists only in another tenant

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
let spaceId: string
let bystanderSid: string
const pageIds: string[] = []

const asAdmin = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
const asBystander = () => ({ host: 'dev.localhost', cookie: `${SESSION_COOKIE}=${bystanderSid}` })

/** A draft created through the real path, then attributed to `by`. */
async function draftBy(by: string, title: string): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title })
  pageIds.push(p.id)
  await admin`UPDATE pages SET created_by = ${by} WHERE id = ${p.id}`
  return p.id
}

beforeAll(async () => {
  await driver.ensureIndex()
  app = await buildApp()
  await app.ready()
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: 'free', name: `odc-sp-${Date.now().toString(36)}` })).id
  await ensureMembers(tenant.id, [AUTHOR, BYSTANDER])
  await admin`INSERT INTO members (tenant_id, sub, role) VALUES (${tenant.id}, ${AUTHOR}, 'member'), (${tenant.id}, ${BYSTANDER}, 'member')
    ON CONFLICT (tenant_id, sub) DO NOTHING`
  await admin`INSERT INTO members (tenant_id, sub, role) VALUES ('tenant_acme', ${ACME_ONLY}, 'member') ON CONFLICT (tenant_id, sub) DO NOTHING`
  bystanderSid = await createSession(valkey, { tenantId: tenant.id, sub: BYSTANDER, role: 'member' })
}, 40_000)

afterAll(async () => {
  for (const id of pageIds) {
    await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
    await admin`DELETE FROM orphan_claims WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM search_outbox WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${id}`.catch(() => {})
  }
  const targets = pageIds.map((id) => `page:${id}`)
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

describe('no count route sits beside the audited enumeration', () => {
  it('neither count route exists, even for an admin', async () => {
    for (const url of ['/admin/orphan-drafts/count', `/admin/members/${AUTHOR}/unpublished-draft-count`]) {
      const res = await app.inject({ method: 'GET', url, headers: asAdmin })
      expect(res.statusCode, url).toBe(404)
      expect(res.body, url + ': no count in the answer').not.toMatch(/"count"\s*:/)
    }
  })

  it('the listing route is audited', async () => {
    const seen: DomainEvent[] = []
    const off = onDomainEvent((e) => { seen.push(e) })
    try {
      const res = await app.inject({ method: 'GET', url: '/admin/orphan-drafts', headers: asAdmin })
      expect(res.statusCode).toBe(200)
      expect(seen.filter((e) => e.type === 'orphan_draft.enumerated')).toHaveLength(1)
      const denied = await app.inject({ method: 'GET', url: '/admin/orphan-drafts', headers: asBystander() })
      expect(denied.statusCode, 'a non-admin is refused with 404').toBe(404)
    } finally { off() }
  })
})

describe('a claimed draft stays listed for the admin who claimed it', () => {
  it('listed with `claimed`, for that admin only, until reassigned', async () => {
    const orphan = await draftBy('odc-gone', 'odc-claimed')
    await deleteObjectTuples(fgaClient, `page:${orphan}`)
    await claimOrphanDraft(db, fgaClient, { tenantId: tenant.id, pageId: orphan, adminSub: 'dev-user' })

    const mine = await listOrphanDrafts(db, fgaClient, { tenantId: tenant.id, adminSub: 'dev-user' })
    expect(mine.find((o) => o.id === orphan), 'the claiming admin still sees it after a reload').toMatchObject({ claimed: true })

    const other = await listOrphanDrafts(db, fgaClient, { tenantId: tenant.id, adminSub: 'odc-other-admin' })
    expect(other.map((o) => o.id), 'another admin does not see this claim').not.toContain(orphan)

    const none = await listOrphanDrafts(db, fgaClient, { tenantId: tenant.id })
    expect(none.map((o) => o.id), 'without a caller, only true orphans (the old contract)').not.toContain(orphan)

    const res = await app.inject({ method: 'GET', url: '/admin/orphan-drafts', headers: asAdmin })
    expect((res.json() as { id: string; claimed?: boolean }[]).find((o) => o.id === orphan)).toMatchObject({ claimed: true })
  })

  it('an expired claim is not listed as held', async () => {
    const orphan = await draftBy('odc-gone', 'odc-expired')
    await deleteObjectTuples(fgaClient, `page:${orphan}`)
    await claimOrphanDraft(db, fgaClient, { tenantId: tenant.id, pageId: orphan, adminSub: 'dev-user' })
    await admin`UPDATE orphan_claims SET expires_at = now() - interval '1 second' WHERE page_id = ${orphan}`
    const mine = await listOrphanDrafts(db, fgaClient, { tenantId: tenant.id, adminSub: 'dev-user' })
    expect(mine.find((o) => o.id === orphan && o.claimed)).toBeUndefined()
  })
})
