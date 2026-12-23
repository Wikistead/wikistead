// Group names may be sensitive, so only admins list them.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { groupFgaId } from '../auth/group-sync.js'
import { buildApp } from '../app.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const GROUP = `tgr-eng-${STAMP}`
const MEMBER = `tgr-member-${STAMP}`
const PRINCIPAL = `group:${groupFgaId(TENANT, GROUP)}#member`

let app: FastifyInstance
let roleId = ''

const dev = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  roleId = `tgr-role-${STAMP}`
  await adminPool`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${roleId}, ${TENANT}, ${`tgr-${STAMP}`}, ARRAY['createSpaces']::text[], 'tenant')`
  // a member in the group, because group names are only stored on members (FGA uses a hash)
  await adminPool`INSERT INTO members (tenant_id, sub, display_name, groups) VALUES (${TENANT}, ${MEMBER}, ${'TGR Member'}, ${[GROUP]})`
}, 120_000)

afterAll(async () => {
  await adminPool`DELETE FROM role_assignments WHERE tenant_id = ${TENANT} AND principal = ${PRINCIPAL}`.catch(() => {})
  await adminPool`DELETE FROM roles WHERE id = ${roleId}`.catch(() => {})
  await adminPool`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub = ${MEMBER}`.catch(() => {})
  await deleteTuples(fgaClient, [{ user: PRINCIPAL, relation: 'space_creator', object: `tenant:${TENANT}` }]).catch(() => {})
  await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('tenant roles can be given to a group, from the admin console', () => {
  it('returns the tenant\'s group names to an admin', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/groups', headers: dev })
    expect(res.statusCode).toBe(200)
    // paged response, with the names under `groups`.
    expect((res.json() as { groups: string[] }).groups).toContain(GROUP)
  })

  it('refuses a non-admin member', async () => {
    const res = await app.inject({
      method: 'GET', url: '/admin/groups',
      headers: { host: 'dev.localhost', authorization: `Bearer dev-token:${MEMBER}` },
    })
    expect([401, 403], `plain member should be refused (got ${res.statusCode})`).toContain(res.statusCode)
  })

  it('writes the tuple the group\'s members hold when assigning by name', async () => {
    // The client sends the name and the server derives the id (group-sync.ts). A client-built
    // `group:<name>#member` would match no membership and grant nobody.
    const res = await app.inject({
      method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: dev,
      payload: { resourceType: 'tenant', resourceId: TENANT, groupName: GROUP },
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().principal, 'the derived id, not the name').toBe(PRINCIPAL)
    // read the tuple directly: `check` reports capabilities, but the tuple must exist for members to
    // inherit it through `group:<id>#member`
    // one principal on one object: a (user, relation, object) tuple is unique.
    const { tuples } = await fgaClient.read({ user: PRINCIPAL, object: `tenant:${TENANT}` })
    expect((tuples ?? []).map((t) => t.key?.relation), 'the capability reached FGA as its leaf').toContain('space_creator')

    // the assignment list returns the name, so the console can show it instead of a hash
    const list = await app.inject({ method: 'GET', url: `/admin/roles/assignments?resourceType=tenant&resourceId=${TENANT}`, headers: dev })
    const row = (list.json() as { principal: string; groupName?: string }[]).find((r) => r.principal === PRINCIPAL)
    expect(row?.groupName).toBe(GROUP)
  }, 120_000)
})
