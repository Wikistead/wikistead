// Granting to a user who is not a member of this tenant is refused at the HTTP boundary, so no orphan
// FGA tuples are written. Grants to a group nobody carries yet remain allowed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { createSpace, deleteSpace, listAllSpaceAccess } from '../routes/spaces.js'
import { createPage, deletePage, publishPage } from '../routes/pages.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)
/** Shaped like a real sub that has lost its tenant prefix. */
const STRANGER = `user:principal-guard${STAMP}0000ffffdeadbeef`
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb
let spaceId = ''
let pageId = ''
let roleId = ''
const cleanup: { user: string; relation: string; object: string }[] = []

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(T))
  spaceId = (await createSpace(db, fgaClient, { tenantId: T, userId: OWNER, plan: 'business', name: `principal-guard-${STAMP}` })).id
  pageId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: T, spaceId, userId: OWNER, title: `principal-guard-${STAMP}` })).id
  await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
  roleId = randomUUID()
  await db.sql`INSERT INTO roles (id, tenant_id, name, capabilities, scope)
               VALUES (${roleId}, ${T}, ${`principal-guard-${STAMP}`}, ARRAY['view']::text[], 'resource')`
}, 180_000)

afterAll(async () => {
  await deleteTuples(fgaClient, cleanup).catch(() => {})
  await db.sql`DELETE FROM role_assignments WHERE role_id = ${roleId}`.catch(() => {})
  await db.sql`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
  await deletePage(db, fgaClient, app.searchDriver, { pageId, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: T, spaceId, userId: OWNER }).catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 120_000)

/** Every request that carries a principal into the store. `body(p)` puts the principal in its place. */
const DOORS: { name: string; url: () => string; body: (p: string) => Record<string, unknown> }[] = [
  { name: 'space grant', url: () => `/spaces/${spaceId}/access`, body: (p) => ({ grantee: p, relation: 'view' }) },
  { name: 'space composite grant', url: () => `/spaces/${spaceId}/access`, body: (p) => ({ grantee: p, relations: ['edit', 'comment'] }) },
  { name: 'page grant', url: () => `/pages/${pageId}/access`, body: (p) => ({ grantee: p, relation: 'view' }) },
  { name: 'page restriction', url: () => `/pages/${pageId}/restrict`, body: (p) => ({ principal: p }) },
  { name: 'role assignment', url: () => `/admin/roles/${roleId}/assignments`, body: (p) => ({ resourceType: 'space', resourceId: spaceId, principal: p }) },
]

const post = (url: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url, headers: H, payload })

describe('a non-member principal is refused on every route', () => {
  it.each(DOORS.map((d) => [d.name, d] as const))('%s refuses a non-member principal', async (_n, door) => {
    const res = await post(door.url(), door.body(STRANGER))
    expect(res.statusCode, `${res.body}`).toBe(400)
    expect(res.json().code, 'and says which rule stopped it, not a bare 400').toBe('not_a_member')
    // Nothing is written.
    for (const object of [`space:${spaceId}`, `page:${pageId}`]) {
      const { tuples } = await fgaClient.read({ user: STRANGER, object })
      expect((tuples ?? []).length, `no tuple was written on ${object} before the refusal`).toBe(0)
    }
  }, 120_000)

  it('an unknown resource still answers 404 before the membership check', async () => {
    // Checking membership first would return 400 and reveal that the resource exists.
    const res = await post(`/admin/roles/${roleId}/assignments`, {
      resourceType: 'space', resourceId: randomUUID(), principal: STRANGER,
    })
    expect(res.statusCode, `an unknown resource hides itself, whoever the principal is: ${res.body}`).toBe(404)
    expect(res.json().code, 'and not the membership refusal').not.toBe('not_a_member')
  }, 60_000)

  it('the roster never shows a principal with no member row', async () => {
    const roster = await listAllSpaceAccess(fgaClient, db, { spaceId, tenantId: T, userId: OWNER })
    expect(roster.some((r) => r.grantee === STRANGER), 'no raw-hex row for a non-member').toBe(false)
  }, 60_000)

  it('a real member is still grantable', async () => {
    const sub = `principal-guard-real-${STAMP}`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${sub}, ${`r-${STAMP}@fixture.test`}, 'member')
                ON CONFLICT (tenant_id, sub) DO NOTHING`
    try {
      const res = await post(`/spaces/${spaceId}/access`, { grantee: `user:${sub}`, relation: 'view' })
      expect(res.statusCode, `a member of this tenant is grantable: ${res.body}`).toBe(204)
      cleanup.push({ user: `user:${sub}`, relation: 'viewer', object: `space:${spaceId}` })
      cleanup.push({ user: `user:${sub}`, relation: 'viewer_member', object: `space:${spaceId}` })
    } finally {
      await admin`DELETE FROM members WHERE tenant_id = ${T} AND sub = ${sub}`.catch(() => {})
    }
  }, 120_000)

  it('a group nobody carries yet is still grantable', async () => {
    // Managers may name a directory group before anyone carrying it has signed in.
    const groupName = `principal-guard-unknown-${STAMP}`
    const res = await post(`/spaces/${spaceId}/access`, { groupName, relation: 'view' })
    expect(res.statusCode, `an unconfirmed group grant is not what the membership guard refuses: ${res.body}`).toBe(204)
    const { groupGrantee } = await import('../auth/group-sync.js')
    const g = groupGrantee(T, groupName)
    cleanup.push({ user: g, relation: 'viewer', object: `space:${spaceId}` })
    cleanup.push({ user: g, relation: 'viewer_member', object: `space:${spaceId}` })
  }, 120_000)
})
