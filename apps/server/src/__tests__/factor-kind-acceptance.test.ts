import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { FACTOR_COOKIE } from '../auth/factor-session.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { startPasskeyEnrolment, startTotpEnrolment, confirmFactor } from '../auth/second-factors.js'
import { storePasskey } from '../auth/passkeys.js'
import { generateTotpSecret, totpCode } from '../auth/totp.js'
import { hashPassword } from '../auth/password-hash.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
// A private tenant: these tests change the tenant-wide policy and delete factor rows.
let T: string
let HOST: string
let pt: PrivateTenant
const STAMP = Date.now().toString(36)
const PASSWORD = 'a password for factor kind tests'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
let H: { host: string; 'content-type': string; 'sec-fetch-site': string }
let AUTH: { host: string; authorization: string; 'content-type': string }

let app: FastifyInstance
let db: TenantDb
let priorLocalLogin = false
const emails: string[] = []

const setStance = (kinds: string) => admin`
  INSERT INTO tenant_login_prefs (tenant_id, second_factor_required, second_factor_kinds, local_login_enabled)
  VALUES (${T}, ${kinds !== 'off'}, ${kinds}, TRUE)
  ON CONFLICT (tenant_id) DO UPDATE
    SET second_factor_required = ${kinds !== 'off'}, second_factor_kinds = ${kinds}, local_login_enabled = TRUE`

/** Creates a member with a password as `/auth/local/accept` does: rows plus the FGA membership. */
async function memberWithPassword(name: string): Promise<{ sub: string; email: string }> {
  const sub = `wlocal_fkind-${name}-${STAMP}`
  const email = `fkind-${name}-${STAMP}@e2e.test`
  emails.push(email)
  await admin`
    INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${sub}, ${email}, 'member')
    ON CONFLICT (tenant_id, sub) DO NOTHING`
  await admin`
    INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
    VALUES (${T}, ${sub}, ${email}, ${await hashPassword(PASSWORD)})
    ON CONFLICT (tenant_id, member_sub) DO UPDATE SET password_hash = EXCLUDED.password_hash`
  const { ensureMembers } = await import('./helpers/membership.js')
  await ensureMembers(T, [sub])
  return { sub, email }
}

const signIn = (identifier: string) =>
  app.inject({ method: 'POST', url: '/auth/local/login', headers: H, payload: JSON.stringify({ identifier, password: PASSWORD }) })

const cookieOf = (res: Awaited<ReturnType<typeof signIn>>) =>
  res.cookies.find((c) => c.name === FACTOR_COOKIE)?.value

beforeAll(async () => {
  pt = await privateTenant(admin, 'tfkind')
  T = pt.id
  HOST = `${pt.slug}.localhost`
  H = { host: HOST, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }
  AUTH = pt.H
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(T))
  const [pref] = await admin<{ local_login_enabled: boolean }[]>`
    SELECT local_login_enabled FROM tenant_login_prefs WHERE tenant_id = ${T}`
  priorLocalLogin = pref?.local_login_enabled ?? false
}, 180_000)

beforeEach(async () => {
  await setStance('off')
  await admin`DELETE FROM member_factors WHERE tenant_id = ${T} AND member_sub = 'dev-user'`.catch(() => {})
})

afterAll(async () => {
  await admin`
    UPDATE tenant_login_prefs SET second_factor_required = FALSE, second_factor_kinds = 'off',
      local_login_enabled = ${priorLocalLogin} WHERE tenant_id = ${T}`.catch(() => {})
  await admin`DELETE FROM member_factors WHERE tenant_id = ${T} AND member_sub = 'dev-user'`.catch(() => {})
  // Leftover seats would push the tenant past its cap in later runs.
  for (const email of emails) {
    const mine = admin`SELECT sub FROM members WHERE tenant_id = ${T} AND email = ${email}`
    await admin`DELETE FROM member_factors WHERE member_sub IN (${mine})`.catch(() => {})
    await admin`DELETE FROM local_credentials WHERE tenant_id = ${T} AND member_sub IN (${mine})`.catch(() => {})
    await admin`DELETE FROM members WHERE tenant_id = ${T} AND email = ${email}`.catch(() => {})
  }
  await pt.dispose()
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 180_000)

describe('sign-in refuses an unaccepted factor kind in both directions', () => {
  it('a passkey assertion is refused under a `totp` stance', async () => {
    // The code branch already filters by kind, so the passkey branch is easy to miss.
    const { sub, email } = await memberWithPassword('pk-under-totp')
    const { factorId } = await startPasskeyEnrolment(db, { tenantId: T, memberSub: sub, label: 'key' })
    await storePasskey(db, {
      tenantId: T, factorId,
      passkey: { credentialId: `cred-fkind-${STAMP}`, publicKey: 'pk', signCount: 0, transports: ['usb'], rpId: HOST },
    })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    await setStance('totp')

    const fsid = cookieOf(await signIn(email))!
    const res = await app.inject({
      method: 'POST', url: '/auth/local/factor',
      headers: { ...H, cookie: `${FACTOR_COOKIE}=${fsid}` },
      payload: JSON.stringify({ passkey: { id: 'whatever' } }),
    })
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('factor_kind_not_accepted')
  }, 180_000)

  it('a code is refused under a `passkey` stance', async () => {
    const { sub, email } = await memberWithPassword('code-under-pk')
    const { factorId } = await startTotpEnrolment(db, { tenantId: T, memberSub: sub, secret: generateTotpSecret() })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    await setStance('passkey')

    const fsid = cookieOf(await signIn(email))!
    const res = await app.inject({
      method: 'POST', url: '/auth/local/factor',
      headers: { ...H, cookie: `${FACTOR_COOKIE}=${fsid}` },
      payload: JSON.stringify({ code: '000000' }),
    })
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code, 'refused for its kind, not as a wrong code').toBe('factor_kind_not_accepted')
  }, 180_000)

  it('the passkey challenge is refused too, not only the assertion', async () => {
    // Otherwise the browser prompts for a key that will then be refused.
    const { sub, email } = await memberWithPassword('challenge')
    const { factorId } = await startPasskeyEnrolment(db, { tenantId: T, memberSub: sub, label: 'key' })
    await storePasskey(db, {
      tenantId: T, factorId,
      passkey: { credentialId: `cred-fkindc-${STAMP}`, publicKey: 'pk', signCount: 0, transports: ['usb'], rpId: HOST },
    })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    await setStance('totp')

    const fsid = cookieOf(await signIn(email))!
    const res = await app.inject({
      method: 'POST', url: '/auth/local/factor/passkey/options',
      headers: { ...H, cookie: `${FACTOR_COOKIE}=${fsid}` }, payload: '{}',
    })
    expect(res.statusCode, res.body).toBe(409)
  }, 180_000)

  it('under `any` both kinds are offered', async () => {
    // Guards against a build that refuses every kind.
    const { sub, email } = await memberWithPassword('any-both')
    const { factorId } = await startPasskeyEnrolment(db, { tenantId: T, memberSub: sub, label: 'key' })
    await storePasskey(db, {
      tenantId: T, factorId,
      passkey: { credentialId: `cred-fkinda-${STAMP}`, publicKey: 'pk', signCount: 0, transports: ['usb'], rpId: HOST },
    })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    await setStance('any')

    const fsid = cookieOf(await signIn(email))!
    const opts = await app.inject({
      method: 'POST', url: '/auth/local/factor/passkey/options',
      headers: { ...H, cookie: `${FACTOR_COOKIE}=${fsid}` }, payload: '{}',
    })
    expect(opts.statusCode, 'a challenge is issued').toBe(200)

    // A wrong code is refused as a wrong code, so the code branch was reached.
    const code = await app.inject({
      method: 'POST', url: '/auth/local/factor',
      headers: { ...H, cookie: `${FACTOR_COOKIE}=${fsid}` }, payload: JSON.stringify({ code: '000000' }),
    })
    expect(code.json<{ code?: string }>().code, `the code path ran :: ${code.body}`).not.toBe('factor_kind_not_accepted')
  }, 180_000)
})

describe('enrolment endpoints refuse an unaccepted kind', () => {
  it('session enrolment answers 409 for an unaccepted kind', async () => {
    // Hiding the button alone leaves the POST usable.
    await setStance('passkey')
    const totp = await app.inject({ method: 'POST', url: '/me/factors/totp', headers: AUTH, payload: '{}' })
    expect(totp.statusCode, totp.body).toBe(409)
    expect(totp.json<{ code: string }>().code).toBe('factor_kind_not_accepted')

    await setStance('totp')
    const key = await app.inject({ method: 'POST', url: '/me/factors/passkey', headers: AUTH, payload: '{}' })
    expect(key.statusCode, key.body).toBe(409)
  }, 180_000)

  it('`off` closes neither enrolment endpoint', async () => {
    // Reading `off` as "accept nothing" would block enrolment and the policy could never be re-enabled.
    await setStance('off')
    const totp = await app.inject({ method: 'POST', url: '/me/factors/totp', headers: AUTH, payload: '{}' })
    expect(totp.statusCode, `an authenticator can still be enrolled :: ${totp.body}`).toBe(201)
    await app.inject({ method: 'DELETE', url: `/me/factors/${totp.json<{ factorId: string }>().factorId}`, headers: AUTH })

    const key = await app.inject({ method: 'POST', url: '/me/factors/passkey', headers: AUTH, payload: '{}' })
    expect(key.statusCode, `and so can a passkey :: ${key.body}`).toBe(201)
    await app.inject({ method: 'DELETE', url: `/me/factors/${key.json<{ factorId: string }>().factorId}`, headers: AUTH })
  }, 180_000)
})

describe('a member with only an unaccepted kind is not locked out', () => {
  it('a member holding only an unaccepted kind is asked to enrol', async () => {
    // Counting any confirmed row as enrolled would ask for a factor that is then refused.
    const { sub, email } = await memberWithPassword('dead-end')
    const { factorId } = await startTotpEnrolment(db, { tenantId: T, memberSub: sub, secret: generateTotpSecret() })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    await setStance('passkey')

    const res = await signIn(email)
    const body = res.json<{ ok: boolean; factor: string; kinds?: string[] }>()
    expect(body.factor, 'they are asked to enrol, because they can present nothing that counts')
      .toBe('enrolment-required')
    expect(body.kinds, 'the response names the kind to offer').toEqual(['passkey'])

    // Enrolment is not refused for holding the factor that does not count.
    const fsid = cookieOf(res)!
    const enrol = await app.inject({
      method: 'POST', url: '/auth/local/factor/enrol',
      headers: { ...H, cookie: `${FACTOR_COOKIE}=${fsid}` }, payload: '{}',
    })
    expect(enrol.json<{ code?: string }>().code, 'not "present your existing factor first"').not.toBe('factor_required')
    // This endpoint only creates TOTP, so it refuses for the missing capability instead.
    expect(enrol.statusCode, enrol.body).toBe(409)
    expect(enrol.json<{ code: string }>().code).toBe('factor_kind_not_accepted')
  }, 180_000)

  it('a member holding an accepted factor is still asked to present it', async () => {
    // Otherwise a password alone would be enough to add an authenticator.
    const { sub, email } = await memberWithPassword('can-present')
    const { factorId } = await startTotpEnrolment(db, { tenantId: T, memberSub: sub, secret: generateTotpSecret() })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    await setStance('totp')

    const res = await signIn(email)
    expect(res.json<{ factor: string }>().factor).toBe('required')
    const fsid = cookieOf(res)!
    const enrol = await app.inject({
      method: 'POST', url: '/auth/local/factor/enrol',
      headers: { ...H, cookie: `${FACTOR_COOKIE}=${fsid}` }, payload: '{}',
    })
    expect(enrol.statusCode).toBe(409)
    expect(enrol.json<{ code: string }>().code).toBe('factor_required')
  }, 180_000)
})

// A pending enrolment has no TTL, so confirm must re-check the policy. Otherwise an enrolment begun
// before the change could yield a session with an unaccepted factor.
describe('confirmation re-checks the accepted kinds', () => {
  it('a pending TOTP begun under `any` cannot be confirmed once the stance is `passkey`', async () => {
    const { sub, email } = await memberWithPassword('late-confirm')
    await setStance('any')
    const started = await app.inject({
      method: 'POST', url: '/auth/local/factor/enrol',
      headers: { ...H, cookie: `${FACTOR_COOKIE}=${cookieOf(await signIn(email))!}` }, payload: '{}',
    })
    expect(started.statusCode, started.body).toBe(201)
    const { factorId, secret } = started.json<{ factorId: string; secret: string }>()

    await setStance('passkey')
    const fsid = cookieOf(await signIn(email))!
    const res = await app.inject({
      method: 'POST', url: `/auth/local/factor/enrol/${factorId}/confirm`,
      headers: { ...H, cookie: `${FACTOR_COOKIE}=${fsid}` },
      payload: JSON.stringify({ code: totpCode(secret, Date.now()) }),
    })
    expect(res.statusCode, `a correct code for an unaccepted kind :: ${res.body}`).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('factor_kind_not_accepted')
    // No session is issued.
    expect(res.cookies.find((c) => c.name === SESSION_COOKIE), 'and no session was handed over').toBeUndefined()
    void sub
  }, 180_000)

  it('the session confirm endpoint refuses it as well', async () => {
    // `dev-user` already has a session, so this is the ordinary settings path.
    await setStance('any')
    const started = await app.inject({ method: 'POST', url: '/me/factors/totp', headers: AUTH, payload: '{}' })
    expect(started.statusCode).toBe(201)
    const { factorId, secret } = started.json<{ factorId: string; secret: string }>()

    await setStance('passkey')
    const res = await app.inject({
      method: 'POST', url: `/me/factors/${factorId}/confirm`, headers: AUTH,
      payload: JSON.stringify({ code: totpCode(secret, Date.now()) }),
    })
    expect(res.statusCode, res.body).toBe(409)

    const [row] = await admin<{ confirmed: boolean }[]>`
      SELECT confirmed_at IS NOT NULL AS confirmed FROM member_factors WHERE id = ${factorId}`
    expect(row?.confirmed, 'the row is still pending').toBe(false)
    await admin`DELETE FROM member_factors WHERE id = ${factorId}`.catch(() => {})
  }, 180_000)

  it('under `any` the same confirm still works', async () => {
    // Guards against a build that refuses every confirm.

    await setStance('any')
    const started = await app.inject({ method: 'POST', url: '/me/factors/totp', headers: AUTH, payload: '{}' })
    const { factorId, secret } = started.json<{ factorId: string; secret: string }>()
    const res = await app.inject({
      method: 'POST', url: `/me/factors/${factorId}/confirm`, headers: AUTH,
      payload: JSON.stringify({ code: totpCode(secret, Date.now()) }),
    })
    expect(res.statusCode, res.body).toBe(200)
    await admin`DELETE FROM member_factors WHERE id = ${factorId}`.catch(() => {})
  }, 180_000)
})
