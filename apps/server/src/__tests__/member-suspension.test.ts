import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { fgaClient } from '@wikistead/authz'
import { deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import { grantsShouldBeRebuilt, isScimSuspension } from '../auth/member-suspension.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const WHO = `susp-${STAMP}`
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
const JSON_H = { ...H, 'content-type': 'application/json' }

let app: FastifyInstance

const state = async (sub: string) =>
  (await admin<{ deactivated_at: Date | null; deactivation_reason: string | null; groups: string[] | null }[]>`
    SELECT deactivated_at, deactivation_reason, groups FROM members WHERE tenant_id = ${TENANT} AND sub = ${sub}`)[0]!
// `checkRelation` only covers space and page, so tenant relations are read from the store.
const tenantHas = async (sub: string, relation: string): Promise<boolean> =>
  (await fgaClient.check({ user: `user:${sub}`, relation, object: `tenant:${TENANT}` })).allowed === true
const isMember = (sub: string) => tenantHas(sub, 'member')

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  await seatMembers(admin, TENANT, [WHO])
  // Suspension deletes the tuple, which fails if it was never written.
  await ensureMembers(TENANT, [WHO])
  await admin`UPDATE members SET groups = ${admin.array(['wiki Editors'])} WHERE tenant_id = ${TENANT} AND sub = ${WHO}`
}, 180_000)

afterAll(async () => {
  await admin`DELETE FROM api_keys WHERE tenant_id = ${TENANT} AND owner_user_id = ${WHO}`.catch(() => {})
  await deleteTuples(fgaClient, memberTuples(TENANT, [WHO])).catch(() => {})
  await unseatMembers(admin, TENANT, [WHO])
  await app.close(); await admin.end(); await pool.end()
}, 120_000)

const suspend = (sub: string) => app.inject({ method: 'POST', url: `/members/${sub}/suspend`, headers: H })
const reactivate = (sub: string) => app.inject({ method: 'POST', url: `/members/${sub}/reactivate`, headers: H })

describe('an admin can suspend a member', () => {
  it('strips the grants, records the reason, and holds the seat', async () => {
    // Grant first, so that removal is observable.
    const before = await isMember(WHO)
    expect(before, 'the fixture really is a member before it is suspended').toBe(true)

    const res = await suspend(WHO)
    expect(res.statusCode, res.body).toBe(200)

    const row = await state(WHO)
    expect(row.deactivated_at, 'the row records the suspension').not.toBeNull()
    expect(row.deactivation_reason, "SCIM reason is not rewritten").toBe('admin')
    expect(row.groups, 'groups are cleared and the UI says so').toEqual([])
    expect(await isMember(WHO), 'the membership tuple is gone').toBe(false)

    // The seat stays held, or suspension would be a way to avoid paying for it.
    const [{ n }] = await admin<{ n: string }[]>`
      SELECT count(*)::text AS n FROM members
      WHERE tenant_id = ${TENANT} AND sub = ${WHO} AND deactivation_reason IS DISTINCT FROM 'scim'`
    expect(Number(n), 'an admin suspension still counts against the plan').toBe(1)
  })

  it('refuses a role change while the member is suspended', async () => {
    // Otherwise promoting a suspended member would write `tenant#admin` again.
    const res = await app.inject({
      method: 'PATCH', url: `/members/${WHO}`, headers: JSON_H, payload: { role: 'admin' },
    })
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json()).toMatchObject({ code: 'member_suspended' })
    expect(await tenantHas(WHO, 'admin'), 'and no admin tuple was written').toBe(false)
  })

  it('is idempotent, and says which it was', async () => {
    const again = await suspend(WHO)
    expect(again.statusCode).toBe(200)
    expect(again.json()).toMatchObject({ alreadySuspended: true })
  })

  it('will not undo what the directory did', async () => {
    // Otherwise a tenant could restore someone its IdP removed.
    await admin`UPDATE members SET deactivation_reason = 'scim' WHERE tenant_id = ${TENANT} AND sub = ${WHO}`
    const res = await reactivate(WHO)
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json()).toMatchObject({ code: 'not_your_suspension' })
    await admin`UPDATE members SET deactivation_reason = 'admin' WHERE tenant_id = ${TENANT} AND sub = ${WHO}`
  })

  it('brings the member back, with the membership tuple', async () => {
    const res = await reactivate(WHO)
    expect(res.statusCode, res.body).toBe(200)
    const row = await state(WHO)
    expect(row.deactivated_at, 'the row is clear').toBeNull()
    expect(await isMember(WHO), 'the membership grant is back').toBe(true)
  })

  it('refuses to suspend the last admin, and refuses to suspend yourself', async () => {
    const last = await suspend('dev-user')
    expect(last.statusCode, last.body).toBe(409)
    // dev-token authenticates as dev-user, so self-suspension is refused before the admin count.
    expect(['self_suspend', 'last_admin']).toContain(last.json().code)
  })

  it('answers 404 for somebody who is not here', async () => {
    expect((await suspend('susp-nobody')).statusCode).toBe(404)
    expect((await reactivate('susp-nobody')).statusCode).toBe(404)
  })
})

describe('rebuild and SCIM suspension predicates', () => {
  // The two default in opposite directions: rebuild nothing, and do not treat work as done.
  it('a rebuild restores a billing freeze and leaves suspensions stripped', () => {
    expect(grantsShouldBeRebuilt(null, null), 'an active member').toBe(true)
    expect(grantsShouldBeRebuilt(new Date(), 'downgrade_freeze'), 'a freeze keeps its tuples').toBe(true)
    expect(grantsShouldBeRebuilt(new Date(), 'admin'), 'an admin suspension stays stripped').toBe(false)
    expect(grantsShouldBeRebuilt(new Date(), 'scim'), 'a directory removal stays stripped').toBe(false)
    expect(grantsShouldBeRebuilt(new Date(), 'something_new'), 'an unknown reason rebuilds nothing').toBe(false)
  })

  it("SCIM treats only its own suspension as done", () => {
    expect(isScimSuspension('scim')).toBe(true)
    expect(isScimSuspension('admin'), "an admin's decision is not SCIM's to consider handled").toBe(false)
    expect(isScimSuspension('downgrade_freeze')).toBe(false)
    expect(isScimSuspension('something_new'), 'an unknown reason is not "already done"').toBe(false)
  })
})
