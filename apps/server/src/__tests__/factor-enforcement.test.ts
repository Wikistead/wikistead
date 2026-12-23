import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'
import { totpCode, generateTotpSecret } from '../auth/totp.js'
import { startTotpEnrolment, confirmFactor } from '../auth/second-factors.js'
import { hashPassword } from '../auth/password-hash.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { FACTOR_COOKIE } from '../auth/factor-session.js'
import { ensureMembers } from './helpers/membership.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
// The login route refuses requests without a same-origin header.
const WEB = { host: 'dev.localhost', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }
const PASSWORD = 'correct horse battery staple x7'

/** Original `local_login_enabled`, restored in afterAll. */
let priorLocalLogin = false
let app: FastifyInstance
let db: TenantDb
const subs: string[] = []

/** A local member with a password. Local subs must start with `wlocal_`. */
async function localMember(name: string, role: 'admin' | 'member'): Promise<{ sub: string; email: string }> {
  const sub = `wlocal_factenf-${name}-${STAMP}`
  const email = `factenf-${name}-${STAMP}@e2e.test`
  subs.push(sub)
  await adminPool`
    INSERT INTO members (tenant_id, sub, email, role) VALUES (${TENANT}, ${sub}, ${email}, ${role})
    ON CONFLICT (tenant_id, sub) DO UPDATE SET role = ${role}`
  await adminPool`
    INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
    VALUES (${TENANT}, ${sub}, ${email}, ${await hashPassword(PASSWORD)})
    ON CONFLICT (tenant_id, member_sub) DO UPDATE SET password_hash = EXCLUDED.password_hash`
  // `establishMemberSession` refuses subjects without FGA membership.
  await ensureMembers(TENANT, [sub])
  return { sub, email }
}

const signIn = (identifier: string) =>
  app.inject({ method: 'POST', url: '/auth/local/login', headers: WEB, payload: JSON.stringify({ identifier, password: PASSWORD }) })

const cookie = (res: { cookies: { name: string; value: string }[] }, name: string) =>
  res.cookies.find((c) => c.name === name)?.value

/**
 * Sets the second-factor policy and forces `local_login_enabled` on. The column defaults to FALSE,
 * so creating a prefs row would otherwise disable password sign-in.
 */
const setStance = (on: boolean) =>
  adminPool`
    INSERT INTO tenant_login_prefs (tenant_id, second_factor_required, second_factor_kinds, local_login_enabled)
    VALUES (${TENANT}, ${on}, ${on ? 'any' : 'off'}, TRUE)
    ON CONFLICT (tenant_id) DO UPDATE
      SET second_factor_required = ${on}, second_factor_kinds = ${on ? 'any' : 'off'}, local_login_enabled = TRUE`
// The runtime reads `second_factor_kinds`. The boolean is kept consistent with it.

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  const [pref] = await adminPool<{ local_login_enabled: boolean }[]>`
    SELECT local_login_enabled FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`
  priorLocalLogin = pref?.local_login_enabled === true
}, 180_000)

beforeEach(async () => {
  await setStance(false)
  // Clear only this file's rate-limit keys, since Valkey is shared with other suites.
  for (const sub of ['dev-user', ...subs]) {
    await app.valkey.del(`authlocal:id:${sub}`).catch(() => {})
  }
  await app.valkey.del(`authlocal:ip:127.0.0.1`).catch(() => {})
})

afterAll(async () => {
  // Restore the prefs because other suites count the tenant's enabled sign-in methods.
  await adminPool`
    UPDATE tenant_login_prefs SET second_factor_required = FALSE, local_login_enabled = ${priorLocalLogin}
    WHERE tenant_id = ${TENANT}`.catch(() => {})
  for (const sub of subs) {
    await adminPool`DELETE FROM member_factors WHERE member_sub = ${sub}`.catch(() => {})
    await adminPool`DELETE FROM local_credentials WHERE member_sub = ${sub}`.catch(() => {})
    await adminPool`DELETE FROM members WHERE sub = ${sub}`.catch(() => {})
  }
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('with the policy off', () => {
  it('signs in with a correct password', async () => {
    const { email } = await localMember('off', 'member')
    const res = await signIn(email)
    expect(res.statusCode, res.body).toBe(200)
    expect(cookie(res, SESSION_COOKIE), 'session cookie').toBeTruthy()
    expect(cookie(res, FACTOR_COOKIE), 'no factor receipt').toBeUndefined()
  }, 120_000)
})

describe('with the policy on', () => {
  it('returns a factor receipt instead of a session', async () => {
    const enrolled = await localMember('has-factor', 'member')
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: enrolled.sub, secret: generateTotpSecret() })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    await setStance(true)

    const res = await signIn(enrolled.email)
    expect(res.statusCode, res.body).toBe(200)
    expect(cookie(res, SESSION_COOKIE), 'no session yet').toBeUndefined()
    expect(cookie(res, FACTOR_COOKIE), 'factor receipt').toBeTruthy()
    expect(res.json<{ factor: string }>().factor, 'factor state').toBe('required')
  }, 120_000)

  it('asks a member without a factor to enrol', async () => {
    // A member without an authenticator must be sent to enrolment. A code prompt would be a dead end.
    const bare = await localMember('no-factor', 'member')
    await setStance(true)
    const res = await signIn(bare.email)
    expect(res.json<{ factor: string }>().factor).toBe('enrolment-required')
    expect(cookie(res, FACTOR_COOKIE)).toBeTruthy()
  }, 120_000)

  it('reveals nothing about factors on a wrong password', async () => {
    // Otherwise sign-in would reveal whether an address exists and is enrolled.
    const m = await localMember('wrong-pw', 'member')
    await setStance(true)
    const res = await app.inject({
      method: 'POST', url: '/auth/local/login', headers: WEB,
      payload: JSON.stringify({ identifier: m.email, password: 'not the password' }),
    })
    expect(res.statusCode).toBe(401)
    expect(cookie(res, FACTOR_COOKIE), 'no receipt for a wrong password').toBeUndefined()
  }, 120_000)
})

describe('factor challenge', () => {
  it('exchanges the receipt for a session and consumes it', async () => {
    const m = await localMember('present', 'member')
    const secret = generateTotpSecret()
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: m.sub, secret })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    await setStance(true)
    const fsid = cookie(await signIn(m.email), FACTOR_COOKIE)!

    const res = await app.inject({
      method: 'POST', url: '/auth/local/factor', headers: { ...WEB, cookie: `${FACTOR_COOKIE}=${fsid}` },
      payload: JSON.stringify({ code: totpCode(secret, Date.now()) }),
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(cookie(res, SESSION_COOKIE), 'session cookie').toBeTruthy()

    // A reusable receipt would let anyone who captured it sign in.
    const again = await app.inject({
      method: 'POST', url: '/auth/local/factor', headers: { ...WEB, cookie: `${FACTOR_COOKIE}=${fsid}` },
      payload: JSON.stringify({ code: totpCode(secret, Date.now() + 30_000) }),
    })
    expect(again.statusCode, 'receipt reused').toBe(401)
  }, 120_000)

  it('refuses a wrong code, and a code already used', async () => {
    const m = await localMember('replay', 'member')
    const secret = generateTotpSecret()
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: m.sub, secret })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    await setStance(true)

    const first = cookie(await signIn(m.email), FACTOR_COOKIE)!
    const bad = await app.inject({
      method: 'POST', url: '/auth/local/factor', headers: { ...WEB, cookie: `${FACTOR_COOKIE}=${first}` },
      payload: JSON.stringify({ code: '000000' }),
    })
    expect(bad.statusCode).toBe(401)
    expect(bad.json<{ code: string }>().code).toBe('factor_code_invalid')

    const code = totpCode(secret, Date.now())
    expect((await app.inject({
      method: 'POST', url: '/auth/local/factor', headers: { ...WEB, cookie: `${FACTOR_COOKIE}=${first}` },
      payload: JSON.stringify({ code }),
    })).statusCode).toBe(200)

    // Replay the same code on a fresh receipt within its time window.
    const second = cookie(await signIn(m.email), FACTOR_COOKIE)!
    const replay = await app.inject({
      method: 'POST', url: '/auth/local/factor', headers: { ...WEB, cookie: `${FACTOR_COOKIE}=${second}` },
      payload: JSON.stringify({ code }),
    })
    expect(replay.statusCode, 'used code accepted again').toBe(401)
    expect(replay.json<{ code: string }>().code).toBe('factor_code_replayed')
  }, 120_000)

  it('refuses without a receipt at all', async () => {
    await setStance(true)
    const res = await app.inject({
      method: 'POST', url: '/auth/local/factor', headers: WEB, payload: JSON.stringify({ code: '123456' }),
    })
    expect(res.statusCode).toBe(401)
    expect(res.json<{ code: string }>().code).toBe('factor_session_expired')
  }, 120_000)
})

describe('enrolment from the interstitial', () => {
  it('lets an unenrolled member enrol and sign in', async () => {
    // Without a session the member cannot reach settings, so enrolment has to be possible here.
    const m = await localMember('circle', 'member')
    await setStance(true)
    const fsid = cookie(await signIn(m.email), FACTOR_COOKIE)!

    const started = await app.inject({
      method: 'POST', url: '/auth/local/factor/enrol', headers: { ...WEB, cookie: `${FACTOR_COOKIE}=${fsid}` },
      payload: '{}',
    })
    expect(started.statusCode, started.body).toBe(201)
    const { factorId, secret } = started.json<{ factorId: string; secret: string }>()

    const done = await app.inject({
      method: 'POST', url: `/auth/local/factor/enrol/${factorId}/confirm`,
      headers: { ...WEB, cookie: `${FACTOR_COOKIE}=${fsid}` },
      payload: JSON.stringify({ code: totpCode(secret, Date.now()) }),
    })
    expect(done.statusCode, done.body).toBe(200)
    // Confirming enrolment with a code counts as the second factor.
    expect(cookie(done, SESSION_COOKIE), 'session cookie').toBeTruthy()
  }, 120_000)

  it('refuses enrolment to a member who already has a factor', async () => {
    // Otherwise a password alone could add an authenticator without re-authentication.
    const m = await localMember('already', 'member')
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: m.sub, secret: generateTotpSecret() })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    await setStance(true)
    const fsid = cookie(await signIn(m.email), FACTOR_COOKIE)!

    const res = await app.inject({
      method: 'POST', url: '/auth/local/factor/enrol', headers: { ...WEB, cookie: `${FACTOR_COOKIE}=${fsid}` },
      payload: '{}',
    })
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('factor_required')
  }, 120_000)

  it('refuses without a receipt', async () => {
    await setStance(true)
    const res = await app.inject({ method: 'POST', url: '/auth/local/factor/enrol', headers: WEB, payload: '{}' })
    expect(res.statusCode).toBe(401)
  }, 120_000)
})
