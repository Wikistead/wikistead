// A raw `group:<name>#member` is well-formed but grants nothing, so FGA is asked about a real member.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, writeTuples, deleteTuples } from '@wikistead/authz'
import { groupGrantee, syncMemberGroups } from '../auth/group-sync.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, publishPage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import { createSession } from '../auth/session.js'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const GROUP = `rag-group-${STAMP}`
const ADMIN = 'dev-user'                 // tenant admin
const MEMBER = `rag-member-${STAMP}`     // member of GROUP

let app: FastifyInstance
let db: TenantDb
let spaceId = ''
let pageId = ''
let roleId = ''
let cookie = ''

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: ADMIN, plan: 'business', name: `rag-${STAMP}` })).id
  const p = await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: ADMIN, title: 'group-target' })
  pageId = p.id
  await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId, subject: `user:${ADMIN}`, createdBy: `user:${ADMIN}` })

  // Group sync writes the membership under the derived id.
  await db.sql`
    INSERT INTO members (tenant_id, sub, role, groups) VALUES (${TENANT}, ${MEMBER}, 'member', ${db.sql.array([GROUP])})
    ON CONFLICT (tenant_id, sub) DO UPDATE SET groups = EXCLUDED.groups`
  await writeTuples(fgaClient, [{ user: `user:${MEMBER}`, relation: 'member', object: `tenant:${TENANT}` }]).catch(() => {})
  await syncMemberGroups(fgaClient, TENANT, MEMBER, [], [GROUP])

  cookie = `wks_sess=${await createSession(app.valkey, { tenantId: TENANT, sub: ADMIN, role: 'admin' })}`
  // Create the role through its route so the fixture does not guess the schema.
  const made = await app.inject({
    method: 'POST', url: '/admin/roles', headers: { host: 'dev.localhost', cookie },
    payload: { name: `rag-role-${STAMP}`, capabilities: ['view'], scope: 'resource' },
  })
  if (made.statusCode !== 201) throw new Error(`role create: ${made.statusCode} ${made.body.slice(0, 200)}`)
  roleId = made.json().id
}, 120_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [{ user: groupGrantee(TENANT, GROUP), relation: 'viewer', object: `space:${spaceId}` }]).catch(() => {})
  await deleteTuples(fgaClient, [{ user: groupGrantee(TENANT, GROUP), relation: 'viewer_member', object: `space:${spaceId}` }]).catch(() => {})
  await syncMemberGroups(fgaClient, TENANT, MEMBER, [GROUP], []).catch(() => {})
  await deleteTuples(fgaClient, [{ user: `user:${MEMBER}`, relation: 'member', object: `tenant:${TENANT}` }]).catch(() => {})
  await adminPool`DELETE FROM role_assignments WHERE role_id = ${roleId}`.catch(() => {})
  await adminPool`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
  await adminPool`DELETE FROM members WHERE sub = ${MEMBER}`.catch(() => {})
  await deletePage(db, fgaClient, app.searchDriver, { pageId, userId: ADMIN }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: ADMIN }).catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('group role assignment', () => {
  it('grants the role to members of the named group', async () => {
    expect(await check(fgaClient, `user:${MEMBER}`, 'view', { type: 'page', id: pageId }), 'nothing before').toBe(false)

    const res = await app.inject({
      method: 'POST', url: `/admin/roles/${roleId}/assignments`,
      headers: { host: 'dev.localhost', cookie },
      payload: { resourceType: 'space', resourceId: spaceId, groupName: GROUP },
    })
    expect(res.statusCode, res.body.slice(0, 200)).toBe(201)

    // A raw-name principal would pass the route's checks and grant nothing.
    expect(await check(fgaClient, `user:${MEMBER}`, 'view', { type: 'page', id: pageId }),
      'the group member actually gained the capability').toBe(true)
  }, 120_000)

  it('membership is not stored under the raw group name', async () => {
    // The two ids differ, and only the derived one has members.
    expect(groupGrantee(TENANT, GROUP)).not.toBe(`group:${GROUP}#member`)
    const { tuples } = await fgaClient.read({ user: `group:${GROUP}#member`, object: `space:${spaceId}` })
    expect(tuples ?? [], 'nothing is addressed by the raw name').toHaveLength(0)
  }, 120_000)
})
