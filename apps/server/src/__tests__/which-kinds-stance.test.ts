// The passkey floor is two because a passkey has no written backup.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { secondFactorStance, secondFactorRequired, floorFor, acceptedKinds, wouldStrandTenant } from '../auth/factor-policy.js'
import { startPasskeyEnrolment, startTotpEnrolment, confirmFactor } from '../auth/second-factors.js'
import { storePasskey } from '../auth/passkeys.js'
import { generateTotpSecret } from '../auth/totp.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import type { Tenant } from '@wikistead/types'
import { onDomainEvent } from '@wikistead/events'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const HOST = 'dev.localhost'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const AUTH = { host: HOST, authorization: 'Bearer dev-token' }
const H = { ...AUTH, 'content-type': 'application/json' }

let app: FastifyInstance
let db: TenantDb
const subs: string[] = []

const setStance = (secondFactorKinds: string) =>
  app.inject({ method: 'PATCH', url: '/admin/login-methods', headers: H, payload: JSON.stringify({ secondFactorKinds }) })
const setBoolean = (secondFactorRequired: boolean) =>
  app.inject({ method: 'PATCH', url: '/admin/login-methods', headers: H, payload: JSON.stringify({ secondFactorRequired }) })

async function seatAdmin(name: string): Promise<string> {
  const sub = `kindsstance-${name}-${STAMP}`
  if (!subs.includes(sub)) subs.push(sub)
  await admin`
    INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${sub}, ${`${sub}@e2e.test`}, 'admin')
    ON CONFLICT (tenant_id, sub) DO UPDATE SET role = 'admin'`
  return sub
}

/** One confirmed passkey for `sub`, made at this host, so it counts. */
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

describe('the floor applies to the selected stance', () => {
  it('refuses a narrowing nobody can satisfy, though the requirement stays on', async () => {
    // `any` is satisfied by a TOTP admin, unlike `passkey`.
    const a = await seatAdmin('narrow')
    await giveTotp(a)
    expect((await setStance('any')).statusCode, 'the requirement goes on').toBe(204)
    expect(await secondFactorRequired(db)).toBe(true)

    const res = await setStance('passkey')
    expect(res.statusCode, res.body).toBe(409)
    // The passkey floor has its own refusal code, so the UI does not tell an admin who already has a factor
    // to enrol one.
    expect(res.json<{ code: string }>().code).toBe('admin_passkey_floor')
    expect(await secondFactorStance(db), 'and nothing was written').toBe('any')
  }, 180_000)

  it('allows the same narrowing once the floor is met across admins', async () => {
    // The count comes from `floorFor`, so the test holds whatever the floor is.
    for (let i = 0; i < floorFor('passkey'); i++) {
      const sub = await seatAdmin(`two-${i}`)
      await givePasskey(sub, `two-${i}`)
    }
    await admin`INSERT INTO tenant_login_prefs (tenant_id, second_factor_required, second_factor_kinds)
                VALUES (${T}, TRUE, 'any')
                ON CONFLICT (tenant_id) DO UPDATE SET second_factor_required = TRUE, second_factor_kinds = 'any'`

    expect((await setStance('passkey')).statusCode).toBe(204)
    expect(await secondFactorStance(db)).toBe('passkey')
  }, 180_000)

  it('refuses one short of the floor and accepts it met by one admin', async () => {
    // Keys are counted, so a small tenant does not need to add a person. Both counts are
    // derived from the floor.
    const floor = floorFor('passkey')
    const a = await seatAdmin('single')
    for (let i = 1; i < floor; i++) await givePasskey(a, `single-${i}`)
    const short = await setStance('passkey')
    expect(short.statusCode, `${floor - 1} of ${floor} passkeys accepted :: ${short.body}`).toBe(409)
    expect(short.json<{ code: string }>().code).toBe('admin_passkey_floor')

    await givePasskey(a, `single-${floor}`)
    expect((await setStance('passkey')).statusCode, 'the whole floor on one admin is that many accidents').toBe(204)
  }, 180_000)

  it('a TOTP does not count towards the passkey floor', async () => {
    // One passkey short plus an authenticator app is still short.
    const a = await seatAdmin('mixed')
    for (let i = 1; i < floorFor('passkey'); i++) await givePasskey(a, `mixed-key-${i}`)
    await giveTotp(a)
    const res = await setStance('passkey')
    expect(res.statusCode, `${floorFor('passkey') - 1} passkeys and a TOTP accepted :: ${res.body}`).toBe(409)
  }, 180_000)
})

describe('off accepts every kind', () => {
  it('so enrolment is never refused by the stance', () => {
    // If `off` accepted no kinds, enrolment would be refused, the floor never met, and the requirement
    // could not be turned on again.
    expect(acceptedKinds('off').sort()).toEqual(['passkey', 'totp'])
    expect(floorFor('off'), 'and nobody has to be able to satisfy nothing').toBe(1)
    expect(acceptedKinds('any').sort(), 'any accepts both too').toEqual(['passkey', 'totp'])
    expect(acceptedKinds('passkey')).toEqual(['passkey'])
    expect(acceptedKinds('totp')).toEqual(['totp'])
  })

  it('turning the stance off is never refused', async () => {
    const a = await seatAdmin('off-path')
    await giveTotp(a)
    expect((await setStance('any')).statusCode).toBe(204)
    // Even with nothing enrolled, there is a way out of a setting nobody can satisfy.
    await admin`DELETE FROM member_factors WHERE member_sub = ${a}`
    expect((await setStance('off')).statusCode, 'no precondition on the way down').toBe(204)
    expect(await secondFactorStance(db)).toBe('off')
  }, 180_000)
})

describe('a one-person workspace is not offered passkeys', () => {
  // With one person the risk is losing the only admin's key, which no floor covers. `tenant_acme` is
  // the seeded single-member tenant. Its admin holds the keys, so only the size is left to refuse.
  const ACME = 'tenant_acme'
  // A session for acme's admin, because the dev bearer is bound to tenant_dev and gets 401 here.
  const setAcme = async (secondFactorKinds: string) => {
    const sid = await createSession(app.valkey, { tenantId: ACME, sub: 'acme-admin', role: 'admin' })
    return app.inject({
      method: 'PATCH', url: '/admin/login-methods',
      headers: { host: 'acme.localhost', 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${sid}` },
      payload: JSON.stringify({ secondFactorKinds }),
    })
  }

  it('refuses `passkey` even with two keys, and still allows `any`', async () => {
    const acmeDb = await acquireTenantDb(asTenant(ACME))
    try {
      for (const tag of ['acme-1', 'acme-2']) {
        const { factorId } = await startPasskeyEnrolment(acmeDb, { tenantId: ACME, memberSub: 'acme-admin', label: tag })
        await storePasskey(acmeDb, {
          tenantId: ACME, factorId,
          passkey: { credentialId: `cred-${tag}-${STAMP}`, publicKey: 'pk', signCount: 0, transports: ['usb'], rpId: 'acme.localhost' },
        })
        await confirmFactor(acmeDb, factorId, { skip: 'test fixture' })
      }
      const res = await setAcme('passkey')
      expect(res.statusCode, res.body).toBe(409)
      expect(res.json<{ code: string }>().code).toBe('passkey_needs_second_member')

      // Same tenant and keys, a setting that does not require more: allowed.
      expect((await setAcme('any')).statusCode, 'requiring a factor at all is still offered').toBe(204)
      expect(await secondFactorStance(acmeDb)).toBe('any')
    } finally {
      await admin`UPDATE tenant_login_prefs SET second_factor_required = FALSE, second_factor_kinds = 'off' WHERE tenant_id = ${ACME}`.catch(() => {})
      await admin`DELETE FROM member_factors WHERE tenant_id = ${ACME} AND member_sub = 'acme-admin'`.catch(() => {})
      await acmeDb.release()
    }
  }, 180_000)
})

describe('legacy boolean field', () => {
  it('maps the boolean to off or any', async () => {
    // Older clients send `secondFactorRequired`.
    const a = await seatAdmin('boolean')
    await giveTotp(a)
    expect((await setBoolean(true)).statusCode).toBe(204)
    expect(await secondFactorStance(db), 'true means "any kind will do"').toBe('any')
    expect(await secondFactorRequired(db)).toBe(true)

    expect((await setBoolean(false)).statusCode).toBe(204)
    expect(await secondFactorStance(db)).toBe('off')
  }, 180_000)

  it('refuses an unknown stance', async () => {
    const res = await setStance('sometimes')
    expect(res.statusCode, res.body).toBe(400)
    expect(await secondFactorStance(db)).toBe('off')
  }, 180_000)
})

// The floor applies to removals too: otherwise two admin passkeys could be deleted one at a time, each
// delete passing because someone still holds an authenticator app that is not accepted.
describe('the floor applies to removals', () => {
  it('refuses removing a passkey at the floor while `passkey` is selected', async () => {
    // Exactly the floor, so the next removal would go below it.
    const a = await seatAdmin('out-a')
    await givePasskey(a, 'out-a')
    for (let i = 1; i < floorFor('passkey'); i++) {
      const other = await seatAdmin(`out-${i}`)
      await givePasskey(other, `out-${i}`)
    }
    await giveTotp(a) // an authenticator app does not count under `passkey`
    expect((await setStance('passkey')).statusCode).toBe(204)

    const [row] = await admin<{ id: string }[]>`
      SELECT id FROM member_factors WHERE member_sub = ${a} AND kind = 'passkey'`
    expect(await wouldStrandTenant(db, { memberSub: a, factorId: row!.id, host: HOST }),
      'the tenant is at the floor, so giving one up takes it below').toBe(true)
  }, 180_000)

  it('allows the same delete with one key above the floor', async () => {
    // One more than the floor: the smallest state where removal is safe.
    const a = await seatAdmin('out3-a')
    await givePasskey(a, 'out3-a')
    for (let i = 1; i <= floorFor('passkey'); i++) {
      const other = await seatAdmin(`out3-${i}`)
      await givePasskey(other, `out3-${i}`)
    }
    expect((await setStance('passkey')).statusCode).toBe(204)

    const [row] = await admin<{ id: string }[]>`
      SELECT id FROM member_factors WHERE member_sub = ${a} AND label = ${'out3-a'}`
    expect(await wouldStrandTenant(db, { memberSub: a, factorId: row!.id, host: HOST }),
      'two keys remain').toBe(false)
  }, 180_000)

  it('allows removing an authenticator app under `passkey`', async () => {
    const a = await seatAdmin('out-app')
    await givePasskey(a, 'out-app-key')
    await givePasskey(a, 'out-app-key2')
    await giveTotp(a)
    expect((await setStance('passkey')).statusCode).toBe(204)

    const [row] = await admin<{ id: string }[]>`
      SELECT id FROM member_factors WHERE member_sub = ${a} AND kind = 'totp'`
    expect(await wouldStrandTenant(db, { memberSub: a, factorId: row!.id, host: HOST })).toBe(false)
  }, 180_000)
})

// The event gained `kinds` and keeps the derived `required` boolean, so existing subscribers keep
// working.
describe('second-factor policy event', () => {
  const emitted: { required: boolean; kinds?: string }[] = []
  let off: (() => void) | undefined

  beforeAll(() => {
    off = onDomainEvent((e) => {
      if (e.type === 'tenant.second_factor_policy_changed' && e.tenantId === T) {
        emitted.push({ required: e.required, kinds: (e as { kinds?: string }).kinds })
      }
    })
  })
  afterAll(() => off?.())

  // `beforeEach` clears factors, so each case seats an admin who can satisfy the setting.
  let n = 0
  beforeEach(async () => {
    // A fresh admin per case: re-enrolling the same sub would stack rows on one member.
    await giveTotp(await seatAdmin(`evt${n++}`))
  })

  it('carries consistent kinds and required values', async () => {
    // Only `off` means "not required".
    for (const [stance, required] of [['any', true], ['totp', true], ['off', false]] as const) {
      emitted.length = 0
      expect((await setStance(stance)).statusCode, `${stance} was refused`).toBe(204)
      const last = emitted.at(-1)
      expect(last, `${stance} emitted nothing`).toBeTruthy()
      expect(last!.kinds, `${stance}: kinds missing`).toBe(stance)
      expect(last!.required, `${stance}: unexpected required value`).toBe(required)
    }
  }, 180_000)

  it('emits a narrowing that does not change required', async () => {
    // `any → totp` is required before and after. `kinds` shows the change, and `required` must stay true.
    await setStance('any')
    emitted.length = 0
    expect((await setStance('totp')).statusCode).toBe(204)
    expect(emitted.map((e) => e.required), 'the requirement appeared to drop during a narrowing')
      .not.toContain(false)
    expect(emitted.at(-1)?.kinds).toBe('totp')
  }, 180_000)
})
