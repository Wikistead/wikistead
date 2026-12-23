import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'
import { totpCode, generateTotpSecret } from '../auth/totp.js'
import { startTotpEnrolment, confirmFactor } from '../auth/second-factors.js'
import { adminWithFactorCount, wouldStrandTenant, secondFactorRequired } from '../auth/factor-policy.js'
import { createSession, readSession } from '../auth/session.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
// The setting is tenant-wide and each case wipes dev-user's factors, so use a private tenant.
// another file). A private tenant owns the policy and the slots.
let TENANT: string
let pt: PrivateTenant
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
let HOST: string
let AUTH: { host: string; authorization: string }
let H: { host: string; authorization: string; 'content-type': string }

let app: FastifyInstance
let db: TenantDb
const subs: string[] = []

const setStance = (secondFactorRequired: boolean) =>
  app.inject({ method: 'PATCH', url: '/admin/login-methods', headers: H, payload: JSON.stringify({ secondFactorRequired }) })

const view = async () =>
  (await app.inject({ method: 'GET', url: '/admin/login-methods', headers: AUTH }))
    .json() as { secondFactorRequired: { selected: boolean; canEnable: boolean; entitled: boolean } }

/** A member with a confirmed factor, the only kind the guards count. */
async function memberWithFactor(name: string, role: 'admin' | 'member'): Promise<string> {
  const sub = `fpswitch-${name}-${STAMP}`
  subs.push(sub)
  await adminPool`
    INSERT INTO members (tenant_id, sub, email, role) VALUES (${TENANT}, ${sub}, ${`${sub}@e2e.test`}, ${role})
    ON CONFLICT (tenant_id, sub) DO UPDATE SET role = ${role}`
  const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: sub, secret: generateTotpSecret() })
  await confirmFactor(db, factorId, { skip: 'test fixture' })
  return sub
}

beforeAll(async () => {
  pt = await privateTenant(adminPool, 'tfps')
  TENANT = pt.id
  HOST = `${pt.slug}.localhost`
  AUTH = pt.AUTH
  H = pt.H
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
}, 180_000)

beforeEach(async () => {
  // Every case sets its own starting state.
  await adminPool`UPDATE tenant_login_prefs SET second_factor_required = FALSE, second_factor_kinds = 'off' WHERE tenant_id = ${TENANT}`.catch(() => {})
  await adminPool`DELETE FROM member_factors WHERE tenant_id = ${TENANT} AND member_sub = 'dev-user'`.catch(() => {})
  for (const sub of subs) await adminPool`DELETE FROM member_factors WHERE member_sub = ${sub}`.catch(() => {})
})

afterAll(async () => {
  await adminPool`UPDATE tenant_login_prefs SET second_factor_required = FALSE, second_factor_kinds = 'off' WHERE tenant_id = ${TENANT}`.catch(() => {})
  await adminPool`DELETE FROM member_factors WHERE tenant_id = ${TENANT} AND member_sub = 'dev-user'`.catch(() => {})
  for (const sub of subs) {
    await adminPool`DELETE FROM member_factors WHERE member_sub = ${sub}`.catch(() => {})
    await adminPool`DELETE FROM members WHERE sub = ${sub}`.catch(() => {})
  }
  await pt.dispose()
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('turning the requirement on', () => {
  it('is refused while no admin holds a factor', async () => {
    // Enabling it now would lock out the admins who could undo it.
    expect(await adminWithFactorCount(db, HOST), 'nobody is enrolled').toBe(0)
    const res = await setStance(true)
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('admin_factor_required')
    expect(await secondFactorRequired(db), 'and nothing was written').toBe(false)
  }, 120_000)

  it('is allowed once one does, and the stance is stored', async () => {
    await memberWithFactor('admin-a', 'admin')
    expect((await setStance(true)).statusCode).toBe(204)
    expect(await secondFactorRequired(db)).toBe(true)
  }, 120_000)

  it('does not count a plain member or an unconfirmed enrolment', async () => {
    // Neither gives an admin a way in.
    await memberWithFactor('plain', 'member')
    const strayAdmin = `fpswitch-stray-${STAMP}`
    subs.push(strayAdmin)
    await adminPool`
      INSERT INTO members (tenant_id, sub, email, role) VALUES (${TENANT}, ${strayAdmin}, ${`${strayAdmin}@e2e.test`}, 'admin')
      ON CONFLICT (tenant_id, sub) DO UPDATE SET role = 'admin'`
    await startTotpEnrolment(db, { tenantId: TENANT, memberSub: strayAdmin, secret: generateTotpSecret() }) // not confirmed

    expect(await adminWithFactorCount(db, HOST), 'neither counts').toBe(0)
    expect((await setStance(true)).statusCode).toBe(409)
  }, 120_000)

  it('turning it off is always allowed', async () => {
    await memberWithFactor('admin-off', 'admin')
    expect((await setStance(true)).statusCode).toBe(204)
    expect((await setStance(false)).statusCode, 'no precondition on the way down').toBe(204)
    expect(await secondFactorRequired(db)).toBe(false)
  }, 120_000)

  it('reports why the switch is unavailable', async () => {
    const before = await view()
    expect(before.secondFactorRequired.selected).toBe(false)
    expect(before.secondFactorRequired.canEnable, 'nobody enrolled yet').toBe(false)
    // Entitlement is reported separately from enrolment because they need different fixes.
    expect(before.secondFactorRequired.entitled, 'entitled by default').toBe(true)

    await memberWithFactor('admin-view', 'admin')
    expect((await view()).secondFactorRequired.canEnable, 'now it can').toBe(true)
  }, 120_000)
})

describe('removing factors while the policy is on', () => {
  it('refuses the last admin factor while the policy is on', async () => {
    // dev-user is the only admin holding a factor.
    const secret = generateTotpSecret()
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user', secret })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    expect((await setStance(true)).statusCode).toBe(204)

    // The code is valid: the last-factor check runs before the code is checked.
    const res = await app.inject({
      method: 'DELETE', headers: AUTH,
      url: `/me/factors/${factorId}?code=${totpCode(secret, Date.now())}`,
    })
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('last_admin_factor')
    expect(await adminWithFactorCount(db, HOST), 'and it is still there').toBe(1)
  }, 120_000)

  it('allows it when another admin holds one', async () => {
    const secret = generateTotpSecret()
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user', secret })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    await memberWithFactor('second-admin', 'admin')
    expect((await setStance(true)).statusCode).toBe(204)

    const res = await app.inject({
      method: 'DELETE', headers: AUTH,
      url: `/me/factors/${factorId}?code=${totpCode(secret, Date.now())}`,
    })
    expect(res.statusCode, res.body).toBe(204)
  }, 120_000)

  it('allows it when the same admin keeps another one', async () => {
    // An admin with two authenticators can remove one.
    const keep = generateTotpSecret()
    const kept = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user', secret: keep })
    await confirmFactor(db, kept.factorId, { skip: 'test fixture' })
    const spare = generateTotpSecret()
    const going = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user', secret: spare })
    await confirmFactor(db, going.factorId, { skip: 'test fixture' })
    expect((await setStance(true)).statusCode).toBe(204)

    const res = await app.inject({
      method: 'DELETE', headers: AUTH,
      url: `/me/factors/${going.factorId}?code=${totpCode(spare, Date.now())}`,
    })
    expect(res.statusCode, res.body).toBe(204)
  }, 120_000)

  it('does not apply while the policy is off', async () => {
    // Without the requirement there is nothing to protect.
    const secret = generateTotpSecret()
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user', secret })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    expect(await secondFactorRequired(db)).toBe(false)

    const res = await app.inject({
      method: 'DELETE', headers: AUTH,
      url: `/me/factors/${factorId}?code=${totpCode(secret, Date.now())}`,
    })
    expect(res.statusCode, res.body).toBe(204)
  }, 120_000)

  // Resetting every factor (`factorId: null`) obeys the same rule.
  it('refuses the self-reset of every factor for the last admin while the policy is on', async () => {
    const secret = generateTotpSecret()
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user', secret })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    expect((await setStance(true)).statusCode).toBe(204)
    const res = await app.inject({
      method: 'POST', url: '/me/factors/reset', headers: H,
      payload: JSON.stringify({ code: totpCode(secret, Date.now()) }),
    })
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('last_admin_factor')
    expect(await adminWithFactorCount(db, HOST), 'and the factor is still there').toBe(1)
  }, 120_000)

  it('allows the self-reset when another admin holds one', async () => {
    const secret = generateTotpSecret()
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user', secret })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    await memberWithFactor('reset-other-admin', 'admin')
    expect((await setStance(true)).statusCode).toBe(204)
    const res = await app.inject({
      method: 'POST', url: '/me/factors/reset', headers: H,
      payload: JSON.stringify({ code: totpCode(secret, Date.now()) }),
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json<{ factorsRemoved: number }>().factorsRemoved).toBe(1)
  }, 120_000)

  it('a member removing their last factor strands nobody', async () => {
    const sub = await memberWithFactor('lone-member', 'member')
    const [row] = await adminPool<{ id: string }[]>`
      SELECT id FROM member_factors WHERE member_sub = ${sub} AND confirmed_at IS NOT NULL`
    expect(await wouldStrandTenant(db, { memberSub: sub, factorId: row!.id, host: HOST }), 'only an admin can strand a tenant')
      .toBe(false)
  }, 120_000)
})

// Turning the requirement on revokes the existing sessions it would now refuse, as any credential
// change does (members.ts). Federated and break-glass sessions are outside the policy and are kept.
describe('turning it on ends the sessions it would now refuse', () => {
  /** A session of each kind, for members without factors. */
  async function sessionsOfEveryDoor() {
    const mk = async (name: string, door: 'local' | 'federated' | 'operator' | undefined) => {
      const sub = `fpswitch-sess-${name}-${STAMP}`
      subs.push(sub)
      await adminPool`
        INSERT INTO members (tenant_id, sub, email, role) VALUES (${TENANT}, ${sub}, ${`${sub}@e2e.test`}, 'member')
        ON CONFLICT (tenant_id, sub) DO UPDATE SET role = 'member'`
      return { sub, sid: await createSession(app.valkey, { tenantId: TENANT, sub, ...(door ? { door } : {}) }) }
    }
    return {
      local: await mk('local', 'local'),
      federated: await mk('fed', 'federated'),
      operator: await mk('op', 'operator'),
      // A session without the field counts as not satisfied.
      doorless: await mk('old', undefined),
    }
  }

  it('revokes password sessions lacking a factor, keeping other sign-in types', async () => {
    await memberWithFactor('admin-sweep', 'admin') // required to enable the policy
    const s = await sessionsOfEveryDoor()
    // A local session that already answered a second factor is kept. It must hold a factor of an accepted
    // kind, since that (not the sign-in method) is what spares it.
    const held = await memberWithFactor('sess-held', 'member')
    const heldSid = await createSession(app.valkey, { tenantId: TENANT, sub: held, door: 'local+factor' })

    expect((await setStance(true)).statusCode).toBe(204)

    expect(await readSession(app.valkey, s.local.sid), 'password session without a factor is revoked').toBeNull()
    expect(await readSession(app.valkey, s.doorless.sid), 'session without the field is revoked').toBeNull()
    expect(await readSession(app.valkey, s.federated.sid), 'IdP sessions are kept').not.toBeNull()
    expect(await readSession(app.valkey, s.operator.sid), 'break-glass session is kept').not.toBeNull()
    expect(await readSession(app.valkey, heldSid), 'a satisfied session is kept').not.toBeNull()
  }, 180_000)

  it('turning it off ends no session', async () => {
    // Relaxing the requirement is not a security event.
    await memberWithFactor('admin-off-sweep', 'admin')
    expect((await setStance(true)).statusCode).toBe(204)
    const s = await sessionsOfEveryDoor()
    expect((await setStance(false)).statusCode).toBe(204)
    expect(await readSession(app.valkey, s.local.sid), 'still signed in').not.toBeNull()
  }, 180_000)
})
