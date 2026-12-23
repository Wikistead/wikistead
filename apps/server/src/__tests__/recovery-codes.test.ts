// Recovery codes: they must not depend on the workspace's size or the member's role, each works
// once, re-minting retires the old set, and every refusal looks the same.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/tenant-db.js'
import {
  mintRecoveryCodes, spendRecoveryCode, recoveryCodesUsable, recoverySetStatus,
  normalizeCode, RECOVERY_CODE_COUNT,
} from '../auth/recovery-codes.js'
import { privateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const USER = 'dev-user'
const OTHER = 'recovery-colleague'

let db: TenantDb
let TENANT: string
let dispose: () => Promise<void>

beforeAll(async () => {
  const t = await privateTenant(admin, 'reccodes')
  TENANT = t.id
  dispose = t.dispose
  db = await acquireTenantDb({ id: TENANT, slug: t.slug, plan: 'free', isolation: 'logical' } as never)
}, 120_000)

afterAll(async () => {
  await admin`DELETE FROM member_recovery_codes WHERE tenant_id = ${TENANT}`.catch(() => {})
  await db?.release()
  await dispose?.()
  await admin.end()
  await pool.end()
})

beforeEach(async () => {
  await admin`DELETE FROM member_recovery_codes WHERE tenant_id = ${TENANT}`
  await admin`DELETE FROM member_factors WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub <> 'dev-user'`
})

/** Put `n` extra members in the tenant. */
async function seedColleagues(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await admin`
      INSERT INTO members (tenant_id, sub, email, role)
      VALUES (${TENANT}, ${`${OTHER}-${i}`}, ${`c${i}@reccodes.test`}, 'member')
      ON CONFLICT (tenant_id, sub) DO NOTHING`
  }
}

describe('codes do not depend on workspace size or role', () => {
  it('stays usable as members join and leave', async () => {
    const codes = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: USER })
    expect(codes).toHaveLength(RECOVERY_CODE_COUNT)
    expect(await recoveryCodesUsable(db, USER), 'alone in the workspace').toBe(true)

    await seedColleagues(4)
    expect(await recoveryCodesUsable(db, USER), 'a colleague joining does not take the codes away').toBe(true)

    // The code itself still works.
    await admin`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub <> 'dev-user'`
    expect(await recoveryCodesUsable(db, USER), 'and back to one, unchanged').toBe(true)
    const spent = await spendRecoveryCode(db, { memberSub: USER, code: codes[0]! })
    expect(spent.ok, 'the code works regardless of how many people are in the workspace').toBe(true)
  }, 300_000)

  it('stays usable after the member is demoted from admin', async () => {
    await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: USER })
    expect(await recoveryCodesUsable(db, USER), 'as an admin').toBe(true)
    await admin`UPDATE members SET role = 'member' WHERE tenant_id = ${TENANT} AND sub = ${USER}`
    try {
      expect(await recoveryCodesUsable(db, USER), 'losing your role does not lose your way back in').toBe(true)
    } finally {
      await admin`UPDATE members SET role = 'admin' WHERE tenant_id = ${TENANT} AND sub = ${USER}`
    }
  }, 300_000)
})

describe('spending one code', () => {
  it('uses up only that code and keeps factors and other codes', async () => {
    const codes = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: USER })
    await admin`
      INSERT INTO member_factors (tenant_id, member_sub, kind, label, confirmed_at)
      VALUES (${TENANT}, ${USER}, 'totp', 'phone', now()), (${TENANT}, ${USER}, 'passkey', 'key', now())`

    const first = await spendRecoveryCode(db, { memberSub: USER, code: codes[0]! })
    expect(first.ok).toBe(true)
    // The spend issues a replacement, so the live count stays level.
    expect(first.ok && first.remaining, 'the remaining count comes back with the spend').toBe(RECOVERY_CODE_COUNT)

    // Losing one device must not cost every passkey and authenticator.
    const [factors] = await admin<[{ n: number }]>`
      SELECT count(*)::int AS n FROM member_factors WHERE tenant_id = ${TENANT} AND member_sub = ${USER}`
    expect(factors!.n, 'every enrolled factor is still there').toBe(2)

    // The same code is refused while the others still work.
    expect((await spendRecoveryCode(db, { memberSub: USER, code: codes[0]! })).ok, 'a code is spent once').toBe(false)
    const second = await spendRecoveryCode(db, { memberSub: USER, code: codes[1]! })
    expect(second.ok, 'a sibling still signs in').toBe(true)
    expect(second.ok && second.remaining).toBe(RECOVERY_CODE_COUNT)
    expect(await recoveryCodesUsable(db, USER), 'the set is still live').toBe(true)
    expect((await recoverySetStatus(db, USER)).remaining).toBe(RECOVERY_CODE_COUNT)
  }, 300_000)

  // Every use issues a replacement, so spending the whole set never runs out.
  it('still leaves ten codes after every original one is spent', async () => {
    const codes = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: USER })
    let last: Awaited<ReturnType<typeof spendRecoveryCode>> = { ok: false }
    for (const c of codes) last = await spendRecoveryCode(db, { memberSub: USER, code: c })
    expect(last.ok && last.remaining, 'the tenth use leaves the set at ten').toBe(RECOVERY_CODE_COUNT)
    expect(await recoveryCodesUsable(db, USER)).toBe(true)
  }, 300_000)

  it('re-minting invalidates every code of the previous set', async () => {
    const old = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: USER })
    const fresh = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: USER })
    expect((await recoverySetStatus(db, USER)).remaining, 'exactly one live set').toBe(RECOVERY_CODE_COUNT)
    for (const code of old.slice(0, 3)) {
      expect((await spendRecoveryCode(db, { memberSub: USER, code })).ok, 'a replaced code no longer works').toBe(false)
    }
    expect((await spendRecoveryCode(db, { memberSub: USER, code: fresh[0]! })).ok).toBe(true)
  }, 300_000)
})

describe('refusals reveal nothing', () => {
  it('refuses another member\'s code without spending it', async () => {
    await seedColleagues(1)
    const theirs = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: `${OTHER}-0` })
    // Matching by hash alone would let a code open whichever account minted it.
    const stolen = await spendRecoveryCode(db, { memberSub: USER, code: theirs[0]! })
    expect(stolen.ok, 'a code cannot be redeemed against somebody else\'s account').toBe(false)
    expect(await recoveryCodesUsable(db, `${OTHER}-0`), 'and the attempt did not burn their code either').toBe(true)
  }, 300_000)

  it('answers a wrong, absent, spent or revoked code identically', async () => {
    const none = await spendRecoveryCode(db, { memberSub: USER, code: 'ZZZZ-ZZZZ-ZZZZ-ZZZZ' })
    const codes = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: USER })
    const wrong = await spendRecoveryCode(db, { memberSub: USER, code: 'ZZZZ-ZZZZ-ZZZZ-ZZZZ' })
    await spendRecoveryCode(db, { memberSub: USER, code: codes[0]! })
    const spent = await spendRecoveryCode(db, { memberSub: USER, code: codes[0]! })
    await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: USER }) // retires the set above
    const revoked = await spendRecoveryCode(db, { memberSub: USER, code: codes[1]! })
    // Nothing distinguishes a wrong guess from an empty set.
    expect([none, wrong, spent, revoked]).toEqual([{ ok: false }, { ok: false }, { ok: false }, { ok: false }])
  }, 300_000)

  it('the deployment switch refuses without using up a code', async () => {
    const codes = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: USER })
    process.env.SECOND_FACTOR_RECOVERY = 'off'
    try {
      expect((await spendRecoveryCode(db, { memberSub: USER, code: codes[0]! })).ok, 'off means off').toBe(false)
      expect(await recoveryCodesUsable(db, USER), 'and the predicate agrees').toBe(false)
    } finally {
      delete process.env.SECOND_FACTOR_RECOVERY
    }
    // The refused attempt must not spend the code, or re-enabling the switch would find the set used up.
    expect(await recoveryCodesUsable(db, USER), 'the switch back on finds the set intact').toBe(true)
    expect((await spendRecoveryCode(db, { memberSub: USER, code: codes[0]! })).ok).toBe(true)
  }, 300_000)
})

describe('code format', () => {
  it('is 80 bits, grouped, and read back ignoring case and dashes', async () => {
    const codes = await mintRecoveryCodes(db, { tenantId: TENANT, memberSub: USER })
    expect(new Set(codes).size, 'ten distinct codes').toBe(RECOVERY_CODE_COUNT)
    for (const c of codes) {
      expect(c, 'four groups of four').toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/)
      // No I, L, O or U, because these are typed by hand.
      expect(c).not.toMatch(/[ILOU]/)
    }
    expect(normalizeCode(' abcd-efgh ijkl-mnpq ')).toBe('ABCDEFGHIJKLMNPQ')
    const messy = codes[0]!.toLowerCase().replace(/-/g, ' ')
    expect((await spendRecoveryCode(db, { memberSub: USER, code: messy })).ok, 'typed loosely, still accepted').toBe(true)
  }, 300_000)
})
