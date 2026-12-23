// `memberIdentitiesEnabled` on GET /admin/surfaces requires both the optional registration marker and
// a tenant admin.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { registerMemberIdentities, resetMemberIdentitiesRegistration } from '../member-identities-sink.js'
import { pool } from '../db/pool.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'

const HOST = 'dev.localhost'
const TENANT = 'tenant_dev'
const PLAIN = `identity-surface-plain-${Date.now().toString(36)}`
let app: FastifyInstance
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  // A member without any admin role, to check the admin half of the condition.
  await seatMembers(admin, TENANT, [PLAIN])
  await ensureMembers(TENANT, [PLAIN])
}, 60_000)

afterEach(() => resetMemberIdentitiesRegistration())
afterAll(async () => {
  await deleteTuples(fgaClient, memberTuples(TENANT, [PLAIN])).catch(() => {})
  await unseatMembers(admin, TENANT, [PLAIN])
  await app.close(); await admin.end(); await valkey.quit(); await pool.end()
}, 60_000)

describe('memberIdentitiesEnabled tracks the registration marker', () => {
  it('reports memberIdentitiesEnabled false to a tenant admin when nothing is registered', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/surfaces', headers: { host: HOST, authorization: 'Bearer dev-token' } })
    expect(res.statusCode, res.body).toBe(200)
    expect((res.json() as { memberIdentitiesEnabled: boolean }).memberIdentitiesEnabled).toBe(false)
  }, 60_000)

  it('returns true for the same request once registered', async () => {
    registerMemberIdentities()
    const res = await app.inject({ method: 'GET', url: '/admin/surfaces', headers: { host: HOST, authorization: 'Bearer dev-token' } })
    expect(res.statusCode, res.body).toBe(200)
    expect((res.json() as { memberIdentitiesEnabled: boolean }).memberIdentitiesEnabled).toBe(true)
  }, 60_000)

  // The client shows a member-row control from this field, so a non-admin must get false.
  it('returns false to a non-admin even when registered', async () => {
    registerMemberIdentities()
    const cookie = `${SESSION_COOKIE}=${await createSession(valkey, { tenantId: TENANT, sub: PLAIN, role: 'member' })}`
    const res = await app.inject({ method: 'GET', url: '/admin/surfaces', headers: { host: HOST, cookie } })
    expect(res.statusCode, res.body).toBe(200)
    expect((res.json() as { memberIdentitiesEnabled: boolean }).memberIdentitiesEnabled, 'a non-admin member must not see the affordance').toBe(false)
  }, 60_000)
})
