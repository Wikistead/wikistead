// A receipt holder has no session, so `kinds` is the screen's only source.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { startPasskeyEnrolment, startTotpEnrolment, confirmFactor } from '../auth/second-factors.js'
import { storePasskey } from '../auth/passkeys.js'
import { generateTotpSecret } from '../auth/totp.js'
import { hashPassword } from '../auth/password-hash.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const HOST = 'dev.localhost'
const PASSWORD = 'a password for the factor tests'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const H = { host: HOST, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }

let app: FastifyInstance
let db: TenantDb
let priorLocalLogin = false
const emails: string[] = []

const setStance = (kinds: string) => admin`
  INSERT INTO tenant_login_prefs (tenant_id, second_factor_required, second_factor_kinds, local_login_enabled)
  VALUES (${T}, ${kinds !== 'off'}, ${kinds}, TRUE)
  ON CONFLICT (tenant_id) DO UPDATE
    SET second_factor_required = ${kinds !== 'off'}, second_factor_kinds = ${kinds}, local_login_enabled = TRUE`

/** A member with a password, made the way `/auth/local/accept` makes one (FGA membership included). */
async function memberWithPassword(name: string): Promise<{ sub: string; email: string }> {
  const sub = `wlocal_pfactorkinds-${name}-${STAMP}`
  const email = `pfactorkinds-${name}-${STAMP}@e2e.test`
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

// Credential ids are unique per tenant, so include a sequence number.
let credentialSeq = 0
const givePasskey = async (sub: string, label: string) => {
  const { factorId } = await startPasskeyEnrolment(db, { tenantId: T, memberSub: sub, label })
  await storePasskey(db, {
    tenantId: T, factorId,
    passkey: {
      credentialId: `cred-kinds-${STAMP}-${credentialSeq++}`,
      publicKey: 'pk', signCount: 0, transports: ['usb'], rpId: HOST,
    },
  })
  await confirmFactor(db, factorId, { skip: 'test fixture' })
}

const giveTotp = async (sub: string) => {
  const { factorId } = await startTotpEnrolment(db, { tenantId: T, memberSub: sub, secret: generateTotpSecret() })
  await confirmFactor(db, factorId, { skip: 'test fixture' })
}

const signIn = (identifier: string) =>
  app.inject({ method: 'POST', url: '/auth/local/login', headers: H, payload: JSON.stringify({ identifier, password: PASSWORD }) })

type Challenge = { ok: false; factor: 'required' | 'enrolment-required'; kinds: string[] }

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(T))
  const [pref] = await admin<{ local_login_enabled: boolean }[]>`
    SELECT local_login_enabled FROM tenant_login_prefs WHERE tenant_id = ${T}`
  priorLocalLogin = pref?.local_login_enabled ?? false
}, 180_000)

beforeEach(async () => { await setStance('off') })

afterAll(async () => {
  await admin`
    UPDATE tenant_login_prefs SET second_factor_required = FALSE, second_factor_kinds = 'off',
      local_login_enabled = ${priorLocalLogin} WHERE tenant_id = ${T}`.catch(() => {})
  // Leftover members would push the tenant past its seat cap.
  for (const email of emails) {
    const mine = admin`SELECT sub FROM members WHERE tenant_id = ${T} AND email = ${email}`
    await admin`DELETE FROM member_passkeys WHERE factor_id IN (SELECT id FROM member_factors WHERE member_sub IN (${mine}))`.catch(() => {})
    await admin`DELETE FROM member_factors WHERE member_sub IN (${mine})`.catch(() => {})
    await admin`DELETE FROM local_credentials WHERE tenant_id = ${T} AND member_sub IN (${mine})`.catch(() => {})
    await admin`DELETE FROM members WHERE tenant_id = ${T} AND email = ${email}`.catch(() => {})
  }
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 180_000)

describe('factor challenge kinds', () => {
  it('a passkey-only member under `any` is not told about authenticator apps', async () => {
    // Offering a code box here would lock out a passkey-only member.
    const { sub, email } = await memberWithPassword('pk-only')
    await givePasskey(sub, 'key')
    await setStance('any')

    const body = (await signIn(email)).json<Challenge>()
    expect(body.factor, 'factor required').toBe('required')
    expect(body.kinds, 'only held kinds are offered').toEqual(['passkey'])
  }, 180_000)

  it('a totp-only member under `any` is offered codes only', async () => {
    const { sub, email } = await memberWithPassword('totp-only')
    await giveTotp(sub)
    await setStance('any')

    const body = (await signIn(email)).json<Challenge>()
    expect(body.factor).toBe('required')
    expect(body.kinds).toEqual(['totp'])
  }, 180_000)

  it('a member holding both is offered both', async () => {
    const { sub, email } = await memberWithPassword('both')
    await givePasskey(sub, 'key')
    await giveTotp(sub)
    await setStance('any')

    const body = (await signIn(email)).json<Challenge>()
    expect(body.factor).toBe('required')
    expect([...body.kinds].sort(), 'both kinds offered').toEqual(['passkey', 'totp'])
  }, 180_000)

  it('a totp holder under `passkey` must enrol a passkey', async () => {
    // Nothing they hold is accepted, so offer what the tenant accepts.
    const { sub, email } = await memberWithPassword('totp-under-pk')
    await giveTotp(sub)
    await setStance('passkey')

    const body = (await signIn(email)).json<Challenge>()
    expect(body.factor, 'unaccepted kind counts as none').toBe('enrolment-required')
    expect(body.kinds, 'enrolment offers the accepted kinds').toEqual(['passkey'])
  }, 180_000)

  it('a member holding nothing is offered everything the stance accepts', async () => {
    const { email } = await memberWithPassword('nothing')
    await setStance('any')

    const body = (await signIn(email)).json<Challenge>()
    expect(body.factor).toBe('enrolment-required')
    expect([...body.kinds].sort(), 'all accepted kinds offered').toEqual(['passkey', 'totp'])
  }, 180_000)
})
