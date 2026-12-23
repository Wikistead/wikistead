// The SSO exempt-admin confirm_required warning through the real suspend, demote and delete routes,
// with real Postgres and OpenFGA. Each route asks for confirmation only when it applies. The unit tests in
// ways-in-after.test.ts call the predicate directly.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
// Three exempt administrators, one per write, since the suspend test deactivates its target.
const WHO_SUSPEND = `suspconfirm-${STAMP}`
const WHO_DEMOTE = `demoteconfirm-${STAMP}`
const WHO_DELETE = `delconfirm-${STAMP}`
const EXEMPT_ADMINS = [WHO_SUSPEND, WHO_DEMOTE, WHO_DELETE]

let app: FastifyInstance
let pt: PrivateTenant

const suspend = (sub: string, confirm?: boolean) =>
  app.inject({ method: 'POST', url: `/members/${sub}/suspend${confirm ? '?confirm=1' : ''}`, headers: pt.AUTH })
const demote = (sub: string, confirm?: boolean) =>
  app.inject({ method: 'PATCH', url: `/members/${sub}`, headers: pt.H, payload: { role: 'member', confirm } })
const remove = (sub: string, confirm?: boolean) =>
  app.inject({ method: 'DELETE', url: `/members/${sub}${confirm ? '?confirm=1' : ''}`, headers: pt.AUTH })

const memberState = async (sub: string) =>
  (await admin<{ deactivated_at: Date | null; role: string }[]>`
    SELECT deactivated_at, role FROM members WHERE tenant_id = ${pt.id} AND sub = ${sub}`)[0]

beforeAll(async () => {
  app = await buildApp()
  pt = await privateTenant(admin, 'tsuspconfirm')
  // dev-user gets a password so assertClosingIsSafe (which runs after the exempt-admin guard) does not
  // raise its own login_lockout 409 on the confirmed write.
  await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
              VALUES (${pt.id}, 'dev-user', 'dev-user@tsuspconfirm.test', 'x') ON CONFLICT DO NOTHING`
  await admin`INSERT INTO tenant_login_prefs (tenant_id, sso_required, local_login_enabled)
              VALUES (${pt.id}, TRUE, TRUE) ON CONFLICT (tenant_id) DO UPDATE SET sso_required = TRUE`
  for (const sub of EXEMPT_ADMINS) {
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${pt.id}, ${sub}, ${`${sub}@tsuspconfirm.test`}, 'admin')`
    await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
                VALUES (${pt.id}, ${sub}, ${`${sub}@tsuspconfirm.test`}, 'x')`
    // Exemptions are granted per test: with another exempt admin holding a password,
    // assertNotLastExemptAdmin would let every write through. Each member needs a row and a tuple, or the
    // tuple writes fail.
    for (const relation of ['member', 'admin']) {
      await writeTuples(fgaClient, [{ user: `user:${sub}`, relation, object: `tenant:${pt.id}` }])
    }
  }
}, 60_000)

/** Grants the target an sso_exemptions row, right before the write under test. */
const exemptAdmin = (sub: string) =>
  admin`INSERT INTO sso_exemptions (tenant_id, member_sub, created_by) VALUES (${pt.id}, ${sub}, 'dev-user')`

afterAll(async () => {
  for (const sub of EXEMPT_ADMINS) {
    for (const relation of ['member', 'admin']) {
      await deleteTuples(fgaClient, [{ user: `user:${sub}`, relation, object: `tenant:${pt.id}` }]).catch(() => {})
    }
  }
  await pt.dispose() // also removes this tenant's credentials, exemptions, login prefs and members
  await app.close()
  await admin.end()
}, 60_000)

describe('confirm_required through the routes', () => {
  it('suspending refuses an unconfirmed write that removes the last exempt admin', async () => {
    await exemptAdmin(WHO_SUSPEND)
    const before = await memberState(WHO_SUSPEND)
    expect(before?.deactivated_at, 'should start active').toBeNull()

    const refused = await suspend(WHO_SUSPEND)
    expect(refused.statusCode, refused.body).toBe(409)
    expect(refused.json().code).toBe('confirm_required')
    // Fastify's default error serializer drops `floor`, so check the message, which names the
    // exempt-administrator case.
    expect(refused.json().message, 'this must be the sso_exempt floor, not last_signin_admin').toMatch(/exempt administrator/)

    const after = await memberState(WHO_SUSPEND)
    expect(after?.deactivated_at, 'row should be untouched').toBeNull()
  }, 30_000)

  it('suspending allows the same write when confirmed', async () => {
    const confirmed = await suspend(WHO_SUSPEND, true)
    expect(confirmed.statusCode, confirmed.body).toBe(200)
    expect(confirmed.json().suspended).toBe(true)

    const after = await memberState(WHO_SUSPEND)
    expect(after?.deactivated_at, 'member should be suspended').not.toBeNull()
  }, 30_000)

  it('demoting (PATCH) is refused unconfirmed and allowed confirmed', async () => {
    await exemptAdmin(WHO_DEMOTE)
    const refused = await demote(WHO_DEMOTE)
    expect(refused.statusCode, refused.body).toBe(409)
    expect(refused.json().code).toBe('confirm_required')
    expect((await memberState(WHO_DEMOTE))?.role, 'a refused write must not have changed the role').toBe('admin')

    const confirmed = await demote(WHO_DEMOTE, true)
    expect(confirmed.statusCode, confirmed.body).toBe(200)
    expect((await memberState(WHO_DEMOTE))?.role, 'a confirmed write must actually demote').toBe('member')
  }, 30_000)

  it('removing (DELETE) is refused unconfirmed and allowed confirmed', async () => {
    await exemptAdmin(WHO_DELETE)
    const refused = await remove(WHO_DELETE)
    expect(refused.statusCode, refused.body).toBe(409)
    expect(refused.json().code).toBe('confirm_required')
    expect(await memberState(WHO_DELETE), 'a refused write must not have removed the row').toBeDefined()

    const confirmed = await remove(WHO_DELETE, true)
    expect(confirmed.statusCode, confirmed.body).toBe(204)
    expect(await memberState(WHO_DELETE), 'a confirmed write must actually remove the row').toBeUndefined()
  }, 30_000)
})
