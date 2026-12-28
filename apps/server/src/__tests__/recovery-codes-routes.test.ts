import { storedSession } from './helpers/stored-sessions.js'
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'
import { totpCode, generateTotpSecret } from '../auth/totp.js'
import { startTotpEnrolment, confirmFactor, totpSecretFor } from '../auth/second-factors.js'
import { hashPassword } from '../auth/password-hash.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { FACTOR_COOKIE } from '../auth/factor-session.js'
import { mintRecoveryCodes, recoveryCodesUsable } from '../auth/recovery-codes.js'
import { buildRecoveryUsedEmail, RECOVERY_USED_CLASS } from '../email/security-builder.js'
import type { EmailOutboxRow } from '../email/outbox.js'
import { ensureMembers } from './helpers/membership.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const WEB = { host: 'dev.localhost', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }
const PASSWORD = 'correct horse battery staple orchid'

let priorLocalLogin = false
let app: FastifyInstance
let db: TenantDb
const subs: string[] = []

async function localMember(name: string, role: 'admin' | 'member' = 'member'): Promise<{ sub: string; email: string }> {
  const sub = `wlocal_rcroutes-${name}-${STAMP}`
  const email = `rcroutes-${name}-${STAMP}@e2e.test`
  subs.push(sub)
  await adminPool`
    INSERT INTO members (tenant_id, sub, email, role) VALUES (${TENANT}, ${sub}, ${email}, ${role})
    ON CONFLICT (tenant_id, sub) DO UPDATE SET role = ${role}`
  await adminPool`
    INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
    VALUES (${TENANT}, ${sub}, ${email}, ${await hashPassword(PASSWORD)})
    ON CONFLICT (tenant_id, member_sub) DO UPDATE SET password_hash = EXCLUDED.password_hash`
  await ensureMembers(TENANT, [sub])
  return { sub, email }
}

/** Give the member a confirmed authenticator and return a code generator for it. */
async function enrolTotp(sub: string): Promise<{ factorId: string; code: () => Promise<string> }> {
  const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: sub, secret: generateTotpSecret() })
  await confirmFactor(db, factorId, { skip: 'test fixture' })
  return { factorId, code: async () => totpCode((await totpSecretFor(db, factorId))!, Date.now()) }
}

const signIn = (identifier: string) =>
  app.inject({ method: 'POST', url: '/auth/local/login', headers: WEB, payload: JSON.stringify({ identifier, password: PASSWORD }) })

const cookie = (res: { cookies: { name: string; value: string }[] }, name: string) =>
  res.cookies.find((c) => c.name === name)?.value

const setStance = (on: boolean) =>
  adminPool`
    INSERT INTO tenant_login_prefs (tenant_id, second_factor_required, second_factor_kinds, local_login_enabled)
    VALUES (${TENANT}, ${on}, ${on ? 'any' : 'off'}, TRUE)
    ON CONFLICT (tenant_id) DO UPDATE
      SET second_factor_required = ${on}, second_factor_kinds = ${on ? 'any' : 'off'}, local_login_enabled = TRUE`

/** Queued notices of one class for a member. */
const queued = async (sub: string, cls: string): Promise<number> => {
  const [row] = await adminPool<[{ n: number }]>`
    SELECT count(*)::int AS n FROM email_outbox WHERE tenant_id = ${TENANT} AND member_sub = ${sub} AND class = ${cls}`
  return row?.n ?? 0
}

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  const [pref] = await adminPool<{ local_login_enabled: boolean }[]>`
    SELECT local_login_enabled FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`
  priorLocalLogin = pref?.local_login_enabled === true
}, 180_000)

beforeEach(async () => {
  await setStance(true)
  for (const sub of ['dev-user', ...subs]) await app.valkey.del(`authlocal:id:${sub}`).catch(() => {})
  await app.valkey.del('authlocal:ip:127.0.0.1').catch(() => {})
})

afterAll(async () => {
  await adminPool`
    UPDATE tenant_login_prefs SET second_factor_required = FALSE, second_factor_kinds = 'off',
                                  local_login_enabled = ${priorLocalLogin}
    WHERE tenant_id = ${TENANT}`.catch(() => {})
  for (const sub of subs) {
    await adminPool`DELETE FROM email_outbox WHERE member_sub = ${sub}`.catch(() => {})
    await adminPool`DELETE FROM member_recovery_codes WHERE member_sub = ${sub}`.catch(() => {})
    await adminPool`DELETE FROM member_factors WHERE member_sub = ${sub}`.catch(() => {})
    await adminPool`DELETE FROM local_credentials WHERE member_sub = ${sub}`.catch(() => {})
    await adminPool`DELETE FROM members WHERE sub = ${sub}`.catch(() => {})
  }
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

/** Get a factor receipt for `email` and spend `code` at the recovery route with it. */
const presentRecovery = async (email: string, code: string) => {
  const start = await signIn(email)
  return app.inject({
    method: 'POST', url: '/auth/local/factor/recovery',
    headers: { ...WEB, cookie: `${FACTOR_COOKIE}=${cookie(start, FACTOR_COOKIE)}` },
    payload: JSON.stringify({ code }),
  })
}

describe('a code replaces the second factor once', () => {
  it('signs in and keeps the factors and other sessions', async () => {
    const m = await localMember('door')
    await enrolTotp(m.sub)
    await enrolTotp(m.sub) // a second authenticator, the one not lost
    const codes = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: m.sub })

    // An existing session on the member's other device.
    await setStance(false)
    const before = await signIn(m.email)
    const oldSid = cookie(before, SESSION_COOKIE)
    expect(oldSid, 'a session existed before the recovery').toBeTruthy()
    await setStance(true)

    const start = await signIn(m.email)
    expect(start.json<{ factor: string; recovery?: boolean }>().factor).toBe('required')
    // There is no session yet, so the sign-in response is the only place the screen can learn that
    // recovery codes exist.
    expect(start.json<{ recovery?: boolean }>().recovery, 'the response says a fallback exists').toBe(true)

    const res = await app.inject({
      method: 'POST', url: '/auth/local/factor/recovery',
      headers: { ...WEB, cookie: `${FACTOR_COOKIE}=${cookie(start, FACTOR_COOKIE)}` },
      payload: JSON.stringify({ code: codes[0]! }),
    })
    expect(res.statusCode, res.body).toBe(200)
    const sid = cookie(res, SESSION_COOKIE)
    expect(sid, 'a full session').toBeTruthy()
    // A replacement takes the spent code's place, so the count stays at ten.
    expect(res.json<{ recoveryRemaining: number; recoveryLow: boolean }>())
      .toMatchObject({ recoveryRemaining: 10, recoveryLow: false })

    const [factors] = await adminPool<[{ n: number }]>`
      SELECT count(*)::int AS n FROM member_factors WHERE member_sub = ${m.sub}`
    expect(factors!.n, 'every enrolled factor is still there').toBe(2)
    expect(await recoveryCodesUsable(db, m.sub), 'the rest of the set still works').toBe(true)
    expect(await storedSession(oldSid!), 'the other session is untouched').not.toBeNull()
    expect(await queued(m.sub, 'recovery_codes_used'), 'the member is told').toBe(1)

    // A code counts as the second step, so the policy guard lets the session through.
    const me = await app.inject({ method: 'GET', url: '/me/factors', headers: { ...WEB, cookie: `${SESSION_COOKIE}=${sid}` } })
    expect(me.statusCode, me.body).toBe(200)

    // The same code is refused the second time.
    const again = await presentRecovery(m.email, codes[0]!)
    expect(again.statusCode, 'a code signs in once').toBe(401)
    expect(again.json<{ code: string }>().code).toBe('recovery_code_invalid')
    expect(cookie(again, SESSION_COOKIE)).toBeUndefined()
  }, 180_000)

  // A use keeps the count level, so a low set is one spent before replacement codes existed. It is
  // built here by marking codes used without a replacement.
  it('prompts for a new set only when three or fewer remain', async () => {
    const m = await localMember('low')
    await enrolTotp(m.sub)
    const codes = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: m.sub })
    const seen: { recoveryRemaining: number; recoveryLow: boolean }[] = []
    const { hashCode } = await import('../auth/recovery-codes.js')
    /** Mark codes used without issuing a replacement. */
    const spentBefore1738 = async (cs: string[]) => {
      for (const c of cs) {
        await adminPool`UPDATE member_recovery_codes SET used_at = now()
          WHERE member_sub = ${m.sub} AND used_at IS NULL AND revoked_at IS NULL AND code_hash = ${hashCode(c.replace(/-/g, ''))}`
      }
    }
    const spend = async (c: string) => {
      const res = await presentRecovery(m.email, c)
      expect(res.statusCode, res.body).toBe(200)
      seen.push(res.json())
      await app.valkey.del(`authlocal:id:${m.sub}`, 'authlocal:ip:127.0.0.1').catch(() => {})
    }
    await spend(codes[0]!) // ten live, ten after
    await spentBefore1738(codes.slice(1, 4))
    await spend(codes[4]!) // seven live before the spend and seven after: the replacement keeps it level
    await spentBefore1738(codes.slice(5, 9))
    await spend(codes[9]!) // three
    expect(seen.map((s) => s.recoveryRemaining)).toEqual([10, 7, 3])
    expect(seen.map((s) => s.recoveryLow), 'low only for the set that was already short').toEqual([false, false, true])
  }, 180_000)

  // NIST SP 800-63B-4 §4.2 and §4.6: the notice says when, from which browser, and what to do if it
  // was not the member.
  it('notice says when, from which browser, and what to do', async () => {
    const m = await localMember('notice')
    await enrolTotp(m.sub)
    const codes = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: m.sub })
    const start = await signIn(m.email)
    const res = await app.inject({
      method: 'POST', url: '/auth/local/factor/recovery',
      headers: {
        ...WEB, cookie: `${FACTOR_COOKIE}=${cookie(start, FACTOR_COOKIE)}`,
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
      },
      payload: JSON.stringify({ code: codes[0]! }),
    })
    expect(res.statusCode, res.body).toBe(200)
    const rows = await adminPool<EmailOutboxRow[]>`
      SELECT * FROM email_outbox WHERE tenant_id = ${TENANT} AND member_sub = ${m.sub} AND class = ${RECOVERY_USED_CLASS}`
    expect(rows).toHaveLength(1)
    expect(rows[0]!.device_label).toBe('Firefox · Windows')
    const ctx = { tenantId: TENANT, baseUrl: null, branding: { productName: 'Wikistead', displayName: null, logoUrl: null, whitelabel: false } }
    const en = await buildRecoveryUsedEmail(rows, { ...ctx, locale: 'en' })
    const ja = await buildRecoveryUsedEmail(rows, { ...ctx, locale: 'ja' })
    if (en.kind !== 'send' || ja.kind !== 'send') throw new Error('the notice was not built')
    expect(en.message.subject).toContain('A recovery code was used')
    expect(en.message.text).toMatch(/When: .+ \(UTC\)/)
    expect(en.message.text).toContain('Firefox · Windows')
    expect(en.message.text).toContain('If this was not you')
    expect(en.message.text).toContain('create a new set of codes')
    // NIST SP 800-63B-4 §4.2.1.1: the replacement is notified with the use.
    expect(en.message.text).toContain('a new code was issued in its place')
    expect(ja.message.text).toContain('代わりに新しいコードを 1 つ発行して')
    expect(ja.message.text).toMatch(/日時：.+ \(UTC\)/)
    expect(ja.message.text).toContain('Firefox · Windows')
    expect(ja.message.text).toContain('心当たりがない場合')
  }, 180_000)

  it('locks after five misses without using up a code', async () => {
    const m = await localMember('limit')
    await enrolTotp(m.sub)
    const codes = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: m.sub })
    const start = await signIn(m.email)
    const attempt = (code: string) => app.inject({
      method: 'POST', url: '/auth/local/factor/recovery',
      headers: { ...WEB, cookie: `${FACTOR_COOKIE}=${cookie(start, FACTOR_COOKIE)}` },
      payload: JSON.stringify({ code }),
    })
    for (let i = 0; i < 5; i++) expect((await attempt('ZZZZ-ZZZZ-ZZZZ-ZZZZ')).statusCode).toBe(401)
    const locked = await attempt(codes[0]!)
    expect(locked.statusCode, 'the sixth try is refused even with a good code').toBe(429)
    expect(locked.json<{ code: string }>().code).toBe('locked')
    expect((await import('../auth/recovery-codes.js').then((r) => r.recoverySetStatus(db, m.sub))).remaining,
      'the refused attempt spent nothing').toBe(10)
  }, 180_000)

  it('refuses without a receipt and with another member\'s code', async () => {
    const mine = await localMember('mine')
    const theirs = await localMember('theirs')
    await enrolTotp(mine.sub); await enrolTotp(theirs.sub)
    const theirCodes = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: theirs.sub })

    const naked = await app.inject({
      method: 'POST', url: '/auth/local/factor/recovery', headers: WEB,
      payload: JSON.stringify({ code: theirCodes[0]! }),
    })
    expect(naked.statusCode, 'refused without a receipt').toBe(401)

    // My receipt with their code.
    const start = await signIn(mine.email)
    const stolen = await app.inject({
      method: 'POST', url: '/auth/local/factor/recovery',
      headers: { ...WEB, cookie: `${FACTOR_COOKIE}=${cookie(start, FACTOR_COOKIE)}` },
      payload: JSON.stringify({ code: theirCodes[0]! }),
    })
    expect(stolen.statusCode, 'a code works only for its owner').toBe(401)
    expect(cookie(stolen, SESSION_COOKIE)).toBeUndefined()
    expect(await recoveryCodesUsable(db, theirs.sub), 'and their code was not used up').toBe(true)
  }, 180_000)

  it('answers every kind of refusal with identical bytes', async () => {
    const m = await localMember('uniform')
    await enrolTotp(m.sub)

    const attempt = async (code: string) => {
      const start = await signIn(m.email)
      const res = await app.inject({
        method: 'POST', url: '/auth/local/factor/recovery',
        headers: { ...WEB, cookie: `${FACTOR_COOKIE}=${cookie(start, FACTOR_COOKIE)}` },
        payload: JSON.stringify({ code }),
      })
      // Clear the limiter between attempts, or the fourth becomes a 429.
      await app.valkey.del(`authlocal:id:${m.sub}`, 'authlocal:ip:127.0.0.1').catch(() => {})
      return { status: res.statusCode, body: res.body }
    }

    const noSet = await attempt('ZZZZ-ZZZZ-ZZZZ-ZZZZ')
    const codes = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: m.sub })
    const wrong = await attempt('ZZZZ-ZZZZ-ZZZZ-ZZZZ')
    await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: m.sub }) // retires the set above
    const revoked = await attempt(codes[0]!)
    process.env.SECOND_FACTOR_RECOVERY = 'off'
    const off = await attempt(codes[1]!)
    delete process.env.SECOND_FACTOR_RECOVERY

    expect([wrong, revoked, off], 'four causes, one answer').toEqual([noSet, noSet, noSet])
  }, 180_000)
})

describe('minting requires re-authentication', () => {
  it('mints only after the session re-authenticates', async () => {
    const m = await localMember('mint')
    const totp = await enrolTotp(m.sub)
    await setStance(false)
    const session = cookie(await signIn(m.email), SESSION_COOKIE)!

    const bare = await app.inject({
      method: 'POST', url: '/me/recovery-codes',
      headers: { ...WEB, cookie: `${SESSION_COOKIE}=${session}` }, payload: '{}',
    })
    // Otherwise a stolen session could mint codes and bypass the second factor.
    expect(bare.statusCode, 'a session alone is not enough').toBe(401)
    expect(bare.json<{ code: string }>().code).toBe('reauth_required')

    const ok = await app.inject({
      method: 'POST', url: '/me/recovery-codes',
      headers: { ...WEB, cookie: `${SESSION_COOKIE}=${session}` },
      payload: JSON.stringify({ password: PASSWORD }),
    })
    expect(ok.statusCode, ok.body).toBe(201)
    expect(ok.json<{ codes: string[] }>().codes, 'ten, once, in this response only').toHaveLength(10)
    expect(await queued(m.sub, 'recovery_codes_minted'), 'and the member is told').toBe(1)

    // The factor's own code also re-authenticates, for a member with no password.
    const byCode = await app.inject({
      method: 'POST', url: '/me/recovery-codes',
      headers: { ...WEB, cookie: `${SESSION_COOKIE}=${session}` },
      payload: JSON.stringify({ code: await totp.code() }),
    })
    expect(byCode.statusCode, byCode.body).toBe(201)
    // Re-minting retired the first set.
    const status = await app.inject({
      method: 'GET', url: '/me/recovery-codes', headers: { ...WEB, cookie: `${SESSION_COOKIE}=${session}` },
    })
    expect(status.json<{ remaining: number }>().remaining, 'exactly one live set').toBe(10)
    // The old set is refused by the recovery route.
    expect((await Promise.all(ok.json<{ codes: string[] }>().codes.slice(0, 2).map(
      (c) => import('../auth/recovery-codes.js').then((m2) => m2.spendRecoveryCode(db, { memberSub: m.sub, code: c })),
    ))).every((r) => !r.ok), 'a printout you replaced is worthless').toBe(true)
  }, 180_000)

  it('reports whether the member has a password', async () => {
    // A password is not a factor and appears in no list the screen can fetch, so this response is
    // where the screen learns whether to offer the password field.
    const m = await localMember('haspw')
    await enrolTotp(m.sub)
    await setStance(false)
    const session = cookie(await signIn(m.email), SESSION_COOKIE)!
    const read = () => app.inject({
      method: 'GET', url: '/me/recovery-codes', headers: { ...WEB, cookie: `${SESSION_COOKIE}=${session}` },
    })

    expect((await read()).json<{ hasPassword: boolean }>().hasPassword, 'they signed in with one').toBe(true)
    // Only existence is returned, never the hash.
    expect(JSON.stringify((await read()).json()), 'no hash, no identifier').not.toMatch(/\$argon|\$scrypt|password_hash/)

    // Remove the password as an administrator would.
    await adminPool`DELETE FROM local_credentials WHERE tenant_id = ${TENANT} AND member_sub = ${m.sub}`
    expect((await read()).json<{ hasPassword: boolean }>().hasPassword, 'reflects the removal').toBe(false)
  }, 180_000)

  it('refuses a member with nothing to recover', async () => {
    const m = await localMember('nofactor')
    await setStance(false)
    const session = cookie(await signIn(m.email), SESSION_COOKIE)!
    const res = await app.inject({
      method: 'POST', url: '/me/recovery-codes',
      headers: { ...WEB, cookie: `${SESSION_COOKIE}=${session}` },
      payload: JSON.stringify({ password: PASSWORD }),
    })
    // The one precondition is about this member's own rows.
    expect(res.statusCode).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('recovery_no_factors')
  }, 180_000)
})

describe('administrator factor reset', () => {
  it('removes the recovery codes with the factors', async () => {
    const victim = await localMember('reset-target')
    await enrolTotp(victim.sub)
    await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: victim.sub })
    expect(await recoveryCodesUsable(db, victim.sub)).toBe(true)

    await setStance(false)
    // Use the admin bearer. The shared `dev-user` fixture has no local credential for a password sign-in.
    const res = await app.inject({
      method: 'DELETE', url: `/members/${encodeURIComponent(victim.sub)}/factors`,
      headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' },
    })
    expect(res.statusCode, res.body).toBe(200)
    // A code set that survived would undo the reset.
    expect(await recoveryCodesUsable(db, victim.sub), 'the set goes with the factors').toBe(false)
  }, 180_000)
})

describe('resetting every second factor', () => {
  it('refuses without re-authentication and changes nothing', async () => {
    const m = await localMember('reset-bare')
    await enrolTotp(m.sub)
    await setStance(false)
    const session = cookie(await signIn(m.email), SESSION_COOKIE)!
    const res = await app.inject({
      method: 'POST', url: '/me/factors/reset',
      headers: { ...WEB, cookie: `${SESSION_COOKIE}=${session}` }, payload: '{}',
    })
    // A stolen session must not be able to strip the factors.
    expect(res.statusCode, res.body).toBe(401)
    expect(res.json<{ code: string }>().code).toBe('reauth_required')
    const [factors] = await adminPool<[{ n: number }]>`
      SELECT count(*)::int AS n FROM member_factors WHERE member_sub = ${m.sub}`
    expect(factors!.n).toBe(1)
  }, 180_000)

  it('clears factors and codes and ends the other sessions', async () => {
    const m = await localMember('reset-self')
    await enrolTotp(m.sub)
    await enrolTotp(m.sub)
    await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: m.sub })
    await setStance(false)
    const other = cookie(await signIn(m.email), SESSION_COOKIE)!
    const here = cookie(await signIn(m.email), SESSION_COOKIE)!

    const res = await app.inject({
      method: 'POST', url: '/me/factors/reset',
      headers: { ...WEB, cookie: `${SESSION_COOKIE}=${here}` },
      payload: JSON.stringify({ password: PASSWORD }),
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ factorsRemoved: 2, recoveryCodesRevoked: 10 })

    const [factors] = await adminPool<[{ n: number }]>`
      SELECT count(*)::int AS n FROM member_factors WHERE member_sub = ${m.sub}`
    expect(factors!.n, 'every factor is gone').toBe(0)
    expect(await recoveryCodesUsable(db, m.sub), 'and so is the set').toBe(false)
    expect(await storedSession(other), 'the other device is signed out').toBeNull()
    expect(await storedSession(here), 'the tab that pressed the button stays signed in').not.toBeNull()

    // The member is emailed about their own removal (factor_removed).
    const notices = await adminPool<{ class: string }[]>`
      SELECT class FROM email_outbox WHERE tenant_id = ${TENANT} AND member_sub = ${m.sub}
        AND class IN ('factor_removed', 'factor_removed_by_admin')`
    expect(notices.map((n) => n.class), 'one self-removal notice').toEqual(['factor_removed'])
  }, 180_000)
})

// The replacement code is returned in the sign-in response and nowhere else.
describe('the replacement code in the sign-in response', () => {
  it('returns it once, uncached, and it signs in', async () => {
    const m = await localMember('replace')
    await enrolTotp(m.sub)
    const codes = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: m.sub })
    const start = await signIn(m.email)
    const factorCookie = `${FACTOR_COOKIE}=${cookie(start, FACTOR_COOKIE)}`
    const res = await app.inject({ method: 'POST', url: '/auth/local/factor/recovery', headers: { ...WEB, cookie: factorCookie }, payload: JSON.stringify({ code: codes[0]! }) })
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json<{ recoveryReplacement?: string; recoveryRemaining: number }>()
    expect(body.recoveryReplacement).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/)
    expect(codes).not.toContain(body.recoveryReplacement)
    expect(res.headers['cache-control'], 'no cache on the way may keep it').toBe('no-store')
    const replacement = body.recoveryReplacement!
    const plain = replacement.replace(/-/g, '')

    // Repeating the request fails because the factor session is gone.
    const replay = await app.inject({ method: 'POST', url: '/auth/local/factor/recovery', headers: { ...WEB, cookie: factorCookie }, payload: JSON.stringify({ code: codes[0]! }) })
    expect(replay.statusCode).toBe(401)
    expect(replay.body).not.toContain(plain)
    expect(replay.body).not.toContain(replacement)

    // The settings status returns counts, never codes.
    const sid = cookie(res, SESSION_COOKIE)
    const status = await app.inject({ method: 'GET', url: '/me/recovery-codes', headers: { ...WEB, cookie: `${SESSION_COOKIE}=${sid}` } })
    expect(status.statusCode, status.body).toBe(200)
    expect(status.body).not.toContain(replacement)
    expect(status.body.replace(/[^0-9A-Z]/gi, '').toUpperCase()).not.toContain(plain)

    // The replacement works once.
    await app.valkey.del(`authlocal:id:${m.sub}`, 'authlocal:ip:127.0.0.1').catch(() => {})
    const used = await presentRecovery(m.email, replacement)
    expect(used.statusCode, used.body).toBe(200)
    expect(used.json<{ recoveryReplacement?: string }>().recoveryReplacement).not.toBe(replacement)
    expect((await presentRecovery(m.email, replacement)).statusCode, 'the replacement is single-use too').toBe(401)
  }, 180_000)

  it('issues no replacement for another member\'s code', async () => {
    const mine = await localMember('rmine')
    const theirs = await localMember('rtheirs')
    await enrolTotp(mine.sub); await enrolTotp(theirs.sub)
    await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: mine.sub })
    const theirCodes = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: theirs.sub })
    const res = await presentRecovery(mine.email, theirCodes[0]!)
    expect(res.statusCode).toBe(401)
    expect(res.body).not.toContain('recoveryReplacement')
    for (const sub of [mine.sub, theirs.sub]) {
      const [row] = await adminPool<[{ n: number }]>`SELECT count(*)::int AS n FROM member_recovery_codes WHERE member_sub = ${sub}`
      expect(row!.n, `${sub}: still the ten minted, nothing issued`).toBe(10)
    }
  }, 180_000)
})
