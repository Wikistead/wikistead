// When SSO is required, `PUT /admin/login-methods` may refuse with "exempt another administrator who has
// one". The exemption list includes `hasCredential` and `isAdmin` so that can be done from the same
// screen. This tests `isAdmin`.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const ADMIN_SUB = `ssorole-admin-${STAMP}`
const MEMBER_SUB = `ssorole-member-${STAMP}`
const GHOST_SUB = `ssorole-ghost-${STAMP}`
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }

let app: FastifyInstance

const list = () => app.inject({ method: 'GET', url: '/admin/sso-exemptions?limit=500', headers: H })

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${ADMIN_SUB}, ${`${ADMIN_SUB}@fixture.test`}, 'admin') ON CONFLICT DO NOTHING`
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${MEMBER_SUB}, ${`${MEMBER_SUB}@fixture.test`}, 'member') ON CONFLICT DO NOTHING`
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${GHOST_SUB}, ${`${GHOST_SUB}@fixture.test`}, 'admin') ON CONFLICT DO NOTHING`
  await admin`INSERT INTO sso_exemptions (tenant_id, member_sub, created_by) VALUES (${T}, ${ADMIN_SUB}, 'dev-user') ON CONFLICT DO NOTHING`
  await admin`INSERT INTO sso_exemptions (tenant_id, member_sub, created_by) VALUES (${T}, ${MEMBER_SUB}, 'dev-user') ON CONFLICT DO NOTHING`
  await admin`INSERT INTO sso_exemptions (tenant_id, member_sub, created_by) VALUES (${T}, ${GHOST_SUB}, 'dev-user') ON CONFLICT DO NOTHING`
  // Exemptions are not deleted with their member, so deleting the member here creates that orphan.
  await admin`DELETE FROM members WHERE tenant_id = ${T} AND sub = ${GHOST_SUB}`
}, 120_000)

afterAll(async () => {
  await admin`DELETE FROM sso_exemptions WHERE tenant_id = ${T} AND member_sub IN (${ADMIN_SUB}, ${MEMBER_SUB}, ${GHOST_SUB})`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${T} AND sub IN (${ADMIN_SUB}, ${MEMBER_SUB}, ${GHOST_SUB})`.catch(() => {})
  await app.close(); await pool.end(); await admin.end()
}, 120_000)

describe('SSO exemption list isAdmin', () => {
  it('sets isAdmin for admins and not for members', async () => {
    const res = await list()
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { exemptions: { memberSub: string; isAdmin: boolean }[] }
    const admin1 = body.exemptions.find((e) => e.memberSub === ADMIN_SUB)
    const member1 = body.exemptions.find((e) => e.memberSub === MEMBER_SUB)
    expect(admin1?.isAdmin, 'admin should have isAdmin').toBe(true)
    expect(member1?.isAdmin, 'member should not have isAdmin').toBe(false)
  }, 120_000)

  it('lists an exemption whose member was removed, with isAdmin false', async () => {
    // No FK links sso_exemptions to members, and the route's LEFT join keeps the orphan row.
    const res = await list()
    const body = res.json() as { exemptions: { memberSub: string; isAdmin: boolean }[] }
    const ghost = body.exemptions.find((e) => e.memberSub === GHOST_SUB)
    expect(ghost, 'orphaned exemption should be listed').toBeDefined()
    expect(ghost?.isAdmin, 'should not be an admin').toBe(false)
  }, 120_000)
})
