// The GET must report the same refusal the PATCH would return, so both call `stanceRefusal`.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { startPasskeyEnrolment, startTotpEnrolment, confirmFactor } from '../auth/second-factors.js'
import { storePasskey } from '../auth/passkeys.js'
import { floorFor } from '../auth/factor-policy.js'
import { generateTotpSecret } from '../auth/totp.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const HOST = 'dev.localhost'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const H = { host: HOST, authorization: 'Bearer dev-token', 'content-type': 'application/json' }

/** Every kind setting the picker offers. `off` is the switch itself. */
const STANCES = ['any', 'passkey', 'totp'] as const

let app: FastifyInstance
let db: TenantDb
const subs: string[] = []

const setStance = (secondFactorKinds: string) =>
  app.inject({ method: 'PATCH', url: '/admin/login-methods', headers: H, payload: JSON.stringify({ secondFactorKinds }) })

const view = async () => {
  const res = await app.inject({ method: 'GET', url: '/admin/login-methods', headers: H })
  expect(res.statusCode, res.body).toBe(200)
  return res.json<{ secondFactorRequired: {
    stance: string; stanceRefusals: Record<string, string | null>; stanceFloors: Record<string, number>
  } }>()
}

async function seatAdmin(name: string): Promise<string> {
  const sub = `refusalstance-${name}-${STAMP}`
  if (!subs.includes(sub)) subs.push(sub)
  await admin`
    INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${sub}, ${`${sub}@e2e.test`}, 'admin')
    ON CONFLICT (tenant_id, sub) DO UPDATE SET role = 'admin'`
  return sub
}

async function givePasskey(sub: string, tag: string): Promise<void> {
  const { factorId } = await startPasskeyEnrolment(db, { tenantId: T, memberSub: sub, label: tag })
  await storePasskey(db, {
    tenantId: T, factorId,
    passkey: { credentialId: `cred-${tag}-${STAMP}`, publicKey: 'pk', signCount: 0, transports: ['usb'], rpId: HOST },
  })
  await confirmFactor(db, factorId, { skip: 'test fixture' })
}

async function giveTotp(sub: string): Promise<void> {
  const { factorId } = await startTotpEnrolment(db, { tenantId: T, memberSub: sub, secret: generateTotpSecret() })
  await confirmFactor(db, factorId, { skip: 'test fixture' })
}

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(T))
}, 180_000)

beforeEach(async () => {
  await admin`UPDATE tenant_login_prefs SET second_factor_required = FALSE, second_factor_kinds = 'off' WHERE tenant_id = ${T}`.catch(() => {})
  await admin`DELETE FROM member_factors WHERE tenant_id = ${T} AND member_sub = 'dev-user'`.catch(() => {})
  for (const sub of subs) await admin`DELETE FROM member_factors WHERE member_sub = ${sub}`.catch(() => {})
})

afterAll(async () => {
  await admin`UPDATE tenant_login_prefs SET second_factor_required = FALSE, second_factor_kinds = 'off' WHERE tenant_id = ${T}`.catch(() => {})
  await admin`DELETE FROM member_factors WHERE tenant_id = ${T} AND member_sub = 'dev-user'`.catch(() => {})
  for (const sub of subs) {
    await admin`DELETE FROM member_factors WHERE member_sub = ${sub}`.catch(() => {})
    await admin`DELETE FROM members WHERE tenant_id = ${T} AND sub = ${sub}`.catch(() => {})
  }
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 180_000)

describe('refusal codes per requirement', () => {
  it('the passkey floor does not use admin_factor_required', async () => {
    // An admin with an authenticator app asks for `passkey`.
    const a = await seatAdmin('holds-totp')
    await giveTotp(a)

    const res = await setStance('passkey')
    expect(res.statusCode, res.body).toBe(409)
    const code = res.json<{ code: string }>().code
    expect(code, 'passkey floor returned admin_factor_required').not.toBe('admin_factor_required')
    expect(code).toBe('admin_passkey_floor')
    // The message names the number and the kind. Fastify's default serialiser puts the status name in
    // `error` and the text in `message`. The number is derived from the floor.
    expect(res.json<{ message: string }>().message).toMatch(
      new RegExp(`\\b${floorFor('passkey')}\\b.*passkeys`, 'i'))
  }, 180_000)

  it('the totp floor has its own refusal (a passkey-only admin cannot satisfy it)', async () => {
    const a = await seatAdmin('holds-passkey')
    await givePasskey(a, 'holds-passkey')

    const res = await setStance('totp')
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('admin_totp_floor')
  }, 180_000)

  it('turning the requirement on with nothing enrolled keeps admin_factor_required', async () => {
    // Nobody has enrolled anything, so "enrol a second factor" is the right message here.
    const res = await setStance('any')
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('admin_factor_required')
  }, 180_000)
})

describe('the GET reports what the PATCH would do', () => {
  it('refuses each stance in the PATCH with the code the GET reported', async () => {
    // One passkey and no authenticator app: `any` passes, `passkey` is one short, `totp` has nobody.
    // Three different answers need a passkey floor above one.
    expect(floorFor('passkey'), 'the three-way walk needs a passkey floor above one').toBeGreaterThan(1)
    const a = await seatAdmin('walk')
    for (let i = 1; i < floorFor('passkey'); i++) await givePasskey(a, `walk-${i}`)

    const seen = (await view()).secondFactorRequired
    const reported = seen.stanceRefusals
    expect(Object.keys(reported).sort(), 'the GET reports every stance the picker offers')
      .toEqual([...STANCES].sort())

    // The UI prints the floor in the refusal message and has no copy of its own.
    expect(Object.keys(seen.stanceFloors).sort(), 'a stance the picker offers has no floor to report')
      .toEqual([...STANCES].sort())
    for (const s of STANCES) {
      expect(seen.stanceFloors[s], `reported floor for ${s} differs from the write`)
        .toBe(floorFor(s))
    }

    const written: Record<string, string | null> = {}
    for (const s of STANCES) {
      const res = await setStance(s)
      written[s] = res.statusCode === 204 ? null : res.json<{ code: string }>().code
      // Reset the tenant so each setting starts from the same state.
      await admin`UPDATE tenant_login_prefs SET second_factor_required = FALSE, second_factor_kinds = 'off' WHERE tenant_id = ${T}`
    }
    expect(written, 'GET and PATCH disagree').toEqual(reported)
    // The three answers are distinct.
    expect(new Set(Object.values(written)).size, 'the walk needs the stances to disagree').toBe(3)
  }, 180_000)

  it('refuses a stance the UI would have disabled', async () => {
    // API callers and stale tabs never render the picker. One key short of the floor.
    const a = await seatAdmin('fortress')
    for (let i = 1; i < floorFor('passkey'); i++) await givePasskey(a, `fortress-${i}`)
    expect((await view()).secondFactorRequired.stanceRefusals.passkey, 'the screen would grey it out')
      .toBe('admin_passkey_floor')

    const res = await setStance('passkey')
    expect(res.statusCode, 'PATCH accepted a refused stance').toBe(409)
    const [row] = await admin<{ second_factor_kinds: string }[]>`
      SELECT second_factor_kinds FROM tenant_login_prefs WHERE tenant_id = ${T}`
    expect(row?.second_factor_kinds, 'nothing should be written').toBe('off')
  }, 180_000)

  it('reports a writable stance as writable', async () => {
    // With the floor met across admins, the change is allowed.
    const a = await seatAdmin('open-a')
    await givePasskey(a, 'open-a')
    for (let i = 1; i < floorFor('passkey'); i++) {
      const other = await seatAdmin(`open-${i}`)
      await givePasskey(other, `open-${i}`)
    }
    await giveTotp(a)

    const reported = (await view()).secondFactorRequired.stanceRefusals
    expect(reported).toEqual({ any: null, passkey: null, totp: null })
    expect((await setStance('passkey')).statusCode).toBe(204)
  }, 180_000)
})
