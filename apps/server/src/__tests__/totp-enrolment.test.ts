// Second-factor enrolment and removal over HTTP: pending visibility, ownership, one-time confirmation
// and the rate limiter.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { totpCode, totpCounter, TOTP_STEP_SECONDS } from '../auth/totp.js'
import { FACTOR_VERIFY_MAX, MAX_FACTORS_PER_MEMBER } from '../routes/second-factor.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
// A private tenant: this file trips the per-member limiter, fills the factor cap and clears factor
// rows, none of which may affect other suites.
let TENANT: string
let pt: PrivateTenant
const STAMP = Date.now().toString(36)
let AUTH: { host: string; authorization: string }
let H: { host: string; authorization: string; 'content-type': string }

let app: FastifyInstance
const factorIds: string[] = []



const post = (url: string, body?: unknown) =>
  app.inject({ method: 'POST', url, headers: H, payload: JSON.stringify(body ?? {}) })

/** Start an enrolment as the dev-token member and remember it for cleanup. */
async function start(label?: string): Promise<{ factorId: string; secret: string; uri: string }> {
  const res = await post('/me/factors/totp', label ? { label } : {})
  expect(res.statusCode, res.body).toBe(201)
  const body = res.json() as { factorId: string; secret: string; uri: string }
  factorIds.push(body.factorId)
  return body
}

beforeAll(async () => {
  pt = await privateTenant(adminPool, 'ttotpenrol')
  TENANT = pt.id
  AUTH = pt.AUTH
  H = pt.H
  app = await buildApp(); await app.ready()
}, 180_000)

// Reset the member before each test: the file starts more enrolments than MAX_FACTORS_PER_MEMBER.
beforeEach(async () => {
  await adminPool`DELETE FROM member_factors WHERE tenant_id = ${TENANT} AND member_sub = 'dev-user'`
    .catch(() => {})
})

afterAll(async () => {
  for (const id of factorIds) {
    await adminPool`DELETE FROM member_factors WHERE id = ${id}`.catch(() => {})
  }
  // Also remove the directly inserted member, in case a test failed before its own cleanup.
  await adminPool`DELETE FROM member_factors WHERE member_sub LIKE ${`totpenrol-%`}`.catch(() => {})
  await adminPool`DELETE FROM members WHERE sub LIKE ${`totpenrol-%`}`.catch(() => {})
  // the limiter is keyed per member and this file trips it
  await app.valkey.del(`factor:try:${TENANT}:dev-user`, `factor:lock:${TENANT}:dev-user`).catch(() => {})
  await pt.dispose()
  await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('starting an enrolment', () => {
  it('hands back the secret once, with a URI a phone can read', async () => {
    const { secret, uri } = await start('work phone')
    expect(secret, 'secret should be base32').toMatch(/^[A-Z2-7]+$/)
    expect(uri.startsWith('otpauth://totp/'), uri).toBe(true)
    expect(new URL(uri).searchParams.get('secret'), 'the URI carries the same secret').toBe(secret)
  }, 120_000)

  it('lists the pending row without counting it as a factor', async () => {
    // Being shown a QR code is not enrolment. The pending row stays visible because the cap counts
    // it and the member must be able to delete it.
    const { factorId } = await start()
    const res = await app.inject({ method: 'GET', url: '/me/factors', headers: AUTH })
    expect(res.statusCode).toBe(200)
    const listed = (res.json() as { factors: { id: string; confirmedAt: string | null }[] }).factors
    const mine = listed.find((f) => f.id === factorId)
    expect(mine, 'pending row should be listed').toBeTruthy()
    expect(mine!.confirmedAt, 'pending row should be unconfirmed').toBeNull()
  }, 120_000)

  it('clears the member\'s abandoned enrolments on a new start', async () => {
    await start(); await start(); await start()
    const { factorId } = await start()
    const [row] = await adminPool<{ n: number }[]>`
      SELECT count(*)::int AS n FROM member_factors
      WHERE tenant_id = ${TENANT} AND member_sub = 'dev-user' AND confirmed_at IS NULL`
    expect(row!.n, 'only the newest pending row should remain').toBe(1)
    expect(await adminPool`SELECT 1 FROM member_factors WHERE id = ${factorId}`).toHaveLength(1)
  }, 120_000)
})

describe('confirming', () => {
  it('takes a real code and puts the factor in the list', async () => {
    const { factorId, secret } = await start('confirmed one')
    const res = await post(`/me/factors/${factorId}/confirm`, { code: totpCode(secret, Date.now()) })
    expect(res.statusCode, res.body).toBe(200)

    const list = (await app.inject({ method: 'GET', url: '/me/factors', headers: AUTH })).json() as {
      factors: { id: string; label: string; confirmedAt: string | null }[]
    }
    const mine = list.factors.find((f) => f.id === factorId)
    expect(mine, 'factor should be listed').toBeTruthy()
    expect(mine!.label).toBe('confirmed one')
    expect(mine!.confirmedAt).toBeTruthy()
  }, 120_000)

  it('gives each enrolment its own secret', async () => {
    // Confirmation is one-shot, so this covers no replay (the sign-in tests do). The confirmed counter is
    // stored (below) so sign-in cannot reuse it.
    const first = await start()
    const code = totpCode(first.secret, Date.now())
    expect((await post(`/me/factors/${first.factorId}/confirm`, { code })).statusCode).toBe(200)

    const second = await start()
    const res = await post(`/me/factors/${second.factorId}/confirm`, { code })
    expect(res.statusCode, res.body).toBe(400)
    expect((res.json() as { code: string }).code, 'wrong for this secret').toBe('factor_code_invalid')
  }, 120_000)

  it('refuses a code from outside the window', async () => {
    const { factorId, secret } = await start()
    const stale = totpCode(secret, Date.now() - 3 * TOTP_STEP_SECONDS * 1000)
    const res = await post(`/me/factors/${factorId}/confirm`, { code: stale })
    expect(res.statusCode).toBe(400)
    expect((res.json() as { code: string }).code).toBe('factor_code_invalid')
  }, 120_000)

  it('returns 404 for another member\'s enrolment', async () => {
    // Confirming it would give them a factor they never proved they hold.
    const otherSub = `totpenrol-other-${STAMP}`
    await adminPool`
      INSERT INTO members (tenant_id, sub, email, role)
      VALUES (${TENANT}, ${otherSub}, ${`${otherSub}@e2e.test`}, 'member') ON CONFLICT DO NOTHING`
    const [row] = await adminPool<{ id: string }[]>`
      INSERT INTO member_factors (tenant_id, member_sub, kind) VALUES (${TENANT}, ${otherSub}, 'totp')
      RETURNING id`
    const theirs = row!.id

    const mine = await post(`/me/factors/${theirs}/confirm`, { code: '000000' })
    expect(mine.statusCode, 'another member\'s enrolment').toBe(404)
    const missing = await post('/me/factors/00000000-0000-0000-0000-000000000000/confirm', { code: '000000' })
    expect(missing.statusCode, 'missing row').toBe(404)
    expect((mine.json() as { code: string }).code).toBe((missing.json() as { code: string }).code)

    await adminPool`DELETE FROM member_factors WHERE member_sub = ${otherSub}`
    await adminPool`DELETE FROM members WHERE sub = ${otherSub}`
  }, 120_000)

  it('refuses to confirm an already-confirmed factor', async () => {
    const { factorId, secret } = await start()
    expect((await post(`/me/factors/${factorId}/confirm`, { code: totpCode(secret, Date.now()) })).statusCode).toBe(200)
    // a fresh code, so only the factor state matters
    const later = totpCode(secret, Date.now() + TOTP_STEP_SECONDS * 1000)
    const res = await post(`/me/factors/${factorId}/confirm`, { code: later })
    expect(res.statusCode, res.body).toBe(404)
  }, 120_000)
})

describe('the limiter', () => {
  it('returns 429 after the budget, even for a correct code', async () => {
    // The lock must be checked before the code.
    await app.valkey.del(`factor:try:${TENANT}:dev-user`, `factor:lock:${TENANT}:dev-user`)
    const { factorId, secret } = await start()

    for (let i = 0; i < FACTOR_VERIFY_MAX; i++) {
      const res = await post(`/me/factors/${factorId}/confirm`, { code: '000000' })
      expect(res.statusCode, `attempt ${i + 1} of ${FACTOR_VERIFY_MAX} should be 400`).toBe(400)
    }
    const locked = await post(`/me/factors/${factorId}/confirm`, { code: totpCode(secret, Date.now()) })
    expect(locked.statusCode, 'correct code after the budget').toBe(429)
    expect((locked.json() as { code: string }).code).toBe('factor_locked')

    await app.valkey.del(`factor:try:${TENANT}:dev-user`, `factor:lock:${TENANT}:dev-user`)
  }, 120_000)

  it('clears the window on success', async () => {
    await app.valkey.del(`factor:try:${TENANT}:dev-user`, `factor:lock:${TENANT}:dev-user`)
    const { factorId, secret } = await start()
    for (let i = 0; i < FACTOR_VERIFY_MAX - 1; i++) {
      await post(`/me/factors/${factorId}/confirm`, { code: '000000' })
    }
    expect((await post(`/me/factors/${factorId}/confirm`, { code: totpCode(secret, Date.now()) })).statusCode).toBe(200)
    expect(await app.valkey.get(`factor:try:${TENANT}:dev-user`), 'the counter is gone').toBeNull()
  }, 120_000)
})


describe('stored counter', () => {
  it('stores the step the code matched', async () => {
    // The verifier returns the matched counter. Checked in the database, since storing
    // `totpCounter(now)` instead would only show with a code from the previous step.
    const { factorId, secret } = await start()
    const at = Date.now() - TOTP_STEP_SECONDS * 1000 // one step behind, still inside the window
    expect((await post(`/me/factors/${factorId}/confirm`, { code: totpCode(secret, at) })).statusCode).toBe(200)

    const [row] = await adminPool<{ last_counter: string }[]>`
      SELECT last_counter FROM member_totp_secrets WHERE factor_id = ${factorId}`
    expect(Number(row!.last_counter), 'the step the code came from, not the current one')
      .toBe(totpCounter(at))
  }, 120_000)
})

describe('factor cap', () => {
  // Last in the file: filling the cap would make other tests fail with `factor_limit_reached`.
  const wipe = () => adminPool`DELETE FROM member_factors WHERE tenant_id = ${TENANT} AND member_sub = 'dev-user'`

  it('refuses an enrolment past the maximum', async () => {
    // Capped instead of paged, so a member can see and remove every factor.
    await wipe()
    // Confirmed rows, because each start discards the member's pending ones.
    for (let i = 0; i < MAX_FACTORS_PER_MEMBER; i++) {
      const f = await start(`fill ${i}`)
      expect((await post(`/me/factors/${f.factorId}/confirm`, { code: totpCode(f.secret, Date.now()) })).statusCode).toBe(200)
    }

    const res = await post('/me/factors/totp', {})
    expect(res.statusCode, res.body).toBe(409)
    expect((res.json() as { code: string }).code).toBe('factor_limit_reached')
    await wipe()
  }, 180_000)
})

// Shares this file's fixture and limiter key.
describe('removing a factor', () => {
  const del = (id: string, code?: string) =>
    app.inject({ method: 'DELETE', url: `/me/factors/${id}${code ? `?code=${code}` : ''}`, headers: AUTH })

  it('refuses without a code from the factor being removed', async () => {
    // Requires re-authentication, so a stolen session cannot remove the factor in one request.
    const { factorId, secret } = await start()
    expect((await post(`/me/factors/${factorId}/confirm`, { code: totpCode(secret, Date.now()) })).statusCode).toBe(200)

    expect((await del(factorId)).statusCode, 'no code at all').toBe(400)
    expect((await del(factorId, '000000')).statusCode, 'a wrong code').toBe(400)
    const still = (await app.inject({ method: 'GET', url: '/me/factors', headers: AUTH })).json() as { factors: { id: string }[] }
    expect(still.factors.map((f) => f.id), 'and it is still there').toContain(factorId)
  }, 120_000)

  it('removes it with a valid code', async () => {
    const { factorId, secret } = await start()
    expect((await post(`/me/factors/${factorId}/confirm`, { code: totpCode(secret, Date.now()) })).statusCode).toBe(200)
    // a code from the next step, since the confirming one is used
    const res = await del(factorId, totpCode(secret, Date.now() + TOTP_STEP_SECONDS * 1000))
    expect(res.statusCode, res.body).toBe(204)

    const after = (await app.inject({ method: 'GET', url: '/me/factors', headers: AUTH })).json() as { factors: { id: string }[] }
    expect(after.factors.map((f) => f.id)).not.toContain(factorId)
    const [row] = await adminPool`SELECT 1 FROM member_totp_secrets WHERE factor_id = ${factorId}`
    expect(row, 'row should be deleted').toBeUndefined()
  }, 120_000)

  it('removes an unconfirmed enrolment without a code', async () => {
    // It protects nothing yet, and requiring a code would make it impossible to remove.
    const { factorId } = await start()
    expect((await del(factorId)).statusCode, 'nothing to prove').toBe(204)
  }, 120_000)

  it('returns 404 for another member\'s factor', async () => {
    const otherSub = `totpenrol-del-${STAMP}`
    await adminPool`
      INSERT INTO members (tenant_id, sub, email, role)
      VALUES (${TENANT}, ${otherSub}, ${`${otherSub}@e2e.test`}, 'member') ON CONFLICT DO NOTHING`
    const [row] = await adminPool<{ id: string }[]>`
      INSERT INTO member_factors (tenant_id, member_sub, kind, confirmed_at)
      VALUES (${TENANT}, ${otherSub}, 'totp', now()) RETURNING id`

    const theirs = await del(row!.id)
    expect(theirs.statusCode).toBe(404)
    const missing = await del('00000000-0000-0000-0000-000000000000')
    expect(missing.statusCode).toBe(404)
    expect((theirs.json() as { code: string }).code).toBe((missing.json() as { code: string }).code)
    expect(await adminPool`SELECT 1 FROM member_factors WHERE id = ${row!.id}`, 'untouched').toHaveLength(1)

    await adminPool`DELETE FROM member_factors WHERE member_sub = ${otherSub}`
    await adminPool`DELETE FROM members WHERE sub = ${otherSub}`
  }, 120_000)

})
