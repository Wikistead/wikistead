import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { FACTOR_COOKIE } from '../auth/factor-session.js'
import { MAX_FACTORS_PER_MEMBER } from '../routes/second-factor.js'
import { interstitialCanMint, INTERSTITIAL_MINTS } from '../auth/factor-policy.js'
import { hashPassword } from '../auth/password-hash.js'
import { ensureMembers } from './helpers/membership.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const HOST = 'dev.localhost'
const PASSWORD = 'a password for interstitial tests'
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

async function memberWithPassword(name: string): Promise<{ sub: string; email: string }> {
  const sub = `wlocal_finter-${name}-${STAMP}`
  const email = `finter-${name}-${STAMP}@e2e.test`
  emails.push(email)
  await admin`
    INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${sub}, ${email}, 'member')
    ON CONFLICT (tenant_id, sub) DO NOTHING`
  await admin`
    INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
    VALUES (${T}, ${sub}, ${email}, ${await hashPassword(PASSWORD)})
    ON CONFLICT (tenant_id, member_sub) DO UPDATE SET password_hash = EXCLUDED.password_hash`
  await ensureMembers(T, [sub])
  return { sub, email }
}

const signIn = (identifier: string) =>
  app.inject({ method: 'POST', url: '/auth/local/login', headers: H, payload: JSON.stringify({ identifier, password: PASSWORD }) })

const receiptFor = async (email: string): Promise<string> => {
  const res = await signIn(email)
  return res.cookies.find((c) => c.name === FACTOR_COOKIE)!.value
}

const startEnrol = (fsid: string, path: 'enrol' | 'enrol/passkey') =>
  app.inject({
    method: 'POST', url: `/auth/local/factor/${path}`,
    headers: { ...H, cookie: `${FACTOR_COOKIE}=${fsid}` }, payload: '{}',
  })

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(T))
  const [pref] = await admin<{ local_login_enabled: boolean }[]>`
    SELECT local_login_enabled FROM tenant_login_prefs WHERE tenant_id = ${T}`
  priorLocalLogin = pref?.local_login_enabled ?? false
}, 180_000)

beforeEach(async () => {
  await setStance('off')
  // The start-side limiter counts per member, and these cases share subs across runs of the file.
  for (const email of emails) {
    const [m] = await admin<{ sub: string }[]>`SELECT sub FROM members WHERE tenant_id = ${T} AND email = ${email}`
    if (m) await app.valkey.del(`authlocal:enrol:${m.sub}`).catch(() => {})
  }
})

afterAll(async () => {
  await admin`
    UPDATE tenant_login_prefs SET second_factor_required = FALSE, second_factor_kinds = 'off',
      local_login_enabled = ${priorLocalLogin} WHERE tenant_id = ${T}`.catch(() => {})
  for (const email of emails) {
    const mine = admin`SELECT sub FROM members WHERE tenant_id = ${T} AND email = ${email}`
    await admin`DELETE FROM member_factors WHERE member_sub IN (${mine})`.catch(() => {})
    await admin`DELETE FROM local_credentials WHERE tenant_id = ${T} AND member_sub IN (${mine})`.catch(() => {})
    await admin`DELETE FROM members WHERE tenant_id = ${T} AND email = ${email}`.catch(() => {})
  }
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 180_000)

describe('the interstitial can create a passkey', () => {
  it('a member with nothing enrolled is issued registration options under a `passkey` stance', async () => {
    // Otherwise this request would answer 409 `factor_kind_not_accepted`.
    const { email } = await memberWithPassword('mint')
    await setStance('passkey')
    const res = await startEnrol(await receiptFor(email), 'enrol/passkey')
    expect(res.statusCode, res.body).toBe(201)
    const body = res.json<{ factorId: string; options: { challenge?: string; rp?: { id?: string } } }>()
    expect(body.factorId, 'a pending row was created').toBeTruthy()
    expect(body.options.challenge, 'and a challenge was banked with it').toBeTruthy()
    expect(body.options.rp?.id, 'registration is for this host').toBe(HOST)
  }, 180_000)

  it('the TOTP endpoint refuses under a `passkey` stance', async () => {
    // The passkey endpoint is the way forward.
    const { email } = await memberWithPassword('totp-under-pk')
    await setStance('passkey')
    const res = await startEnrol(await receiptFor(email), 'enrol')
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('factor_kind_not_accepted')
  }, 180_000)

  it('the passkey endpoint refuses under a `totp` stance', async () => {
    // The endpoint must not ignore the tenant's accepted kinds.
    const { email } = await memberWithPassword('pk-under-totp')
    await setStance('totp')
    const res = await startEnrol(await receiptFor(email), 'enrol/passkey')
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('factor_kind_not_accepted')
  }, 180_000)
})

describe('both endpoints apply the cap, discard and rate limit', () => {
  it('an abandoned enrolment is discarded rather than banked against the cap', async () => {
    // Repeated starts must not pile up pending rows against a cap the member cannot see.
    const { sub, email } = await memberWithPassword('discard')
    await setStance('any')
    const fsid = await receiptFor(email)
    for (let i = 0; i < 3; i++) expect((await startEnrol(fsid, 'enrol')).statusCode).toBe(201)

    const [row] = await admin<{ n: number }[]>`
      SELECT count(*)::int AS n FROM member_factors WHERE member_sub = ${sub}`
    expect(row!.n, 'three starts leave one pending row').toBe(1)
  }, 180_000)

  it('the cap applies here too', async () => {
    // Fill the cap with rejected kinds. Accepted ones would be refused earlier with
    // "present the one you have".
    const { sub, email } = await memberWithPassword('cap')
    await setStance('passkey')
    for (let i = 0; i < MAX_FACTORS_PER_MEMBER; i++) {
      await admin`
        INSERT INTO member_factors (tenant_id, member_sub, kind, label, confirmed_at)
        VALUES (${T}, ${sub}, 'totp', ${`full-${i}`}, now())`
    }
    const res = await startEnrol(await receiptFor(email), 'enrol/passkey')
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('factor_limit_reached')
  }, 180_000)

  it('starting enrolment is rate limited, not only confirming', async () => {
    // Otherwise options could be requested without limit.
    const { email } = await memberWithPassword('limit')
    await setStance('any')
    const fsid = await receiptFor(email)
    let locked = 0
    for (let i = 0; i < 40; i++) {
      const res = await startEnrol(fsid, 'enrol')
      if (res.statusCode === 429) { locked++; break }
    }
    expect(locked, 'the endpoint locks before forty attempts').toBe(1)
  }, 180_000)
})

describe('the policy switch guard', () => {
  it('`interstitialCanMint` is true for every stance', () => {
    for (const stance of ['off', 'any', 'passkey', 'totp'] as const) {
      expect(interstitialCanMint(stance), `${stance} is reachable`).toBe(true)
    }
  })

  it('and false for a stance whose kinds no endpoint creates', () => {
    // Empty the list of creatable kinds and call the real function. The list is module state shared
    // with other cases, so it is restored afterwards.
    const real = [...INTERSTITIAL_MINTS]
    try {
      INTERSTITIAL_MINTS.length = 0
      for (const stance of ['any', 'passkey', 'totp'] as const) {
        expect(interstitialCanMint(stance), `${stance} is reachable with nothing creatable`).toBe(false)
      }
      // `off` accepts every kind, so it must be unreachable here too.
      expect(interstitialCanMint('off'), 'answered from the stance name').toBe(false)

      // One kind is enough only for a setting that accepts it.
      INTERSTITIAL_MINTS.push('totp')
      expect(interstitialCanMint('totp'), 'TOTP makes a TOTP stance reachable').toBe(true)
      expect(interstitialCanMint('passkey'), 'TOTP does not make a passkey stance reachable').toBe(false)
    } finally {
      INTERSTITIAL_MINTS.length = 0
      INTERSTITIAL_MINTS.push(...real)
    }
  })
})
