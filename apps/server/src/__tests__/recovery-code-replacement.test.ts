// Using a recovery code invalidates it and issues one replacement (NIST SP 800-63B-4 §4.2.1.1).
// This covers the store. The HTTP behaviour is in recovery-codes-routes.test.ts.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/tenant-db.js'
import {
  mintRecoveryCodes, spendRecoveryCode, recoverySetStatus, hashCode, normalizeCode, RECOVERY_CODE_COUNT,
} from '../auth/recovery-codes.js'
import { privateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const USER = 'dev-user'
const OTHER = 'recovery-other'

let A: { id: string; db: TenantDb; db2: TenantDb; dispose: () => Promise<void> }
let B: { id: string; db: TenantDb; dispose: () => Promise<void> }

const rows = (tenantId: string, sub: string) => admin<{ code_hash: Buffer; used_at: Date | null; revoked_at: Date | null }[]>`
  SELECT code_hash, used_at, revoked_at FROM member_recovery_codes WHERE tenant_id = ${tenantId} AND member_sub = ${sub}`

beforeAll(async () => {
  const a = await privateTenant(admin, 'recrepla')
  const b = await privateTenant(admin, 'recreplb')
  const open = (t: { id: string; slug: string }) => acquireTenantDb({ id: t.id, slug: t.slug, plan: 'free', isolation: 'logical' } as never)
  // Two connections on A so the race below runs two transactions side by side.
  A = { id: a.id, db: await open(a), db2: await open(a), dispose: a.dispose }
  B = { id: b.id, db: await open(b), dispose: b.dispose }
}, 120_000)

afterAll(async () => {
  for (const id of [A?.id, B?.id]) await admin`DELETE FROM member_recovery_codes WHERE tenant_id = ${id ?? ''}`.catch(() => {})
  await A?.db.release(); await A?.db2.release(); await B?.db.release()
  await A?.dispose(); await B?.dispose()
  await admin.end()
  await pool.end()
})

beforeEach(async () => {
  for (const id of [A.id, B.id]) await admin`DELETE FROM member_recovery_codes WHERE tenant_id = ${id}`
})

describe('using a code issues one replacement', () => {
  it('returns a working new code and refuses the spent one', async () => {
    const codes = await mintRecoveryCodes(A.db, { tenantId: A.id, memberSub: USER })
    const spent = await spendRecoveryCode(A.db, { memberSub: USER, code: codes[0]! })
    if (!spent.ok) throw new Error('the minted code was refused')
    // Same shape as a minted code: 80 bits, four groups of four, no ambiguous glyphs.
    expect(spent.replacement).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/)
    expect(codes, 'a new code, not one of the set').not.toContain(spent.replacement)
    expect(spent.remaining, 'the count stays where it was').toBe(RECOVERY_CODE_COUNT)

    expect((await spendRecoveryCode(A.db, { memberSub: USER, code: codes[0]! })).ok, 'the spent code is used up').toBe(false)
    const again = await spendRecoveryCode(A.db, { memberSub: USER, code: spent.replacement })
    expect(again.ok, 'the replacement is a working code').toBe(true)
    expect(again.ok && again.replacement, 'and spending it issues its own replacement').not.toBe(spent.replacement)
    expect((await spendRecoveryCode(A.db, { memberSub: USER, code: spent.replacement })).ok, 'once').toBe(false)
  }, 300_000)

  it('stores only the hash of the replacement', async () => {
    const codes = await mintRecoveryCodes(A.db, { tenantId: A.id, memberSub: USER })
    const spent = await spendRecoveryCode(A.db, { memberSub: USER, code: codes[0]! })
    if (!spent.ok) throw new Error('the minted code was refused')
    const all = await admin<Record<string, unknown>[]>`SELECT * FROM member_recovery_codes WHERE tenant_id = ${A.id}`
    const plain = normalizeCode(spent.replacement)
    for (const r of all) {
      for (const v of Object.values(r)) {
        const text = Buffer.isBuffer(v) ? v.toString('latin1') : String(v)
        expect(text.toUpperCase().replace(/[^0-9A-Z]/g, '')).not.toContain(plain)
      }
    }
    const live = (await rows(A.id, USER)).filter((r) => !r.used_at && !r.revoked_at)
    expect(live.some((r) => r.code_hash.equals(hashCode(plain))), 'the replacement is held as its SHA-256').toBe(true)
    expect(JSON.stringify(await recoverySetStatus(A.db, USER))).not.toContain(plain)
  }, 300_000)

  it('re-minting retires the replacement with the rest', async () => {
    const codes = await mintRecoveryCodes(A.db, { tenantId: A.id, memberSub: USER })
    const spent = await spendRecoveryCode(A.db, { memberSub: USER, code: codes[0]! })
    if (!spent.ok) throw new Error('the minted code was refused')
    await mintRecoveryCodes(A.db, { tenantId: A.id, memberSub: USER })
    expect((await spendRecoveryCode(A.db, { memberSub: USER, code: spent.replacement })).ok).toBe(false)
  }, 300_000)

  it('refuses and issues nothing when the deployment switch is off', async () => {
    const codes = await mintRecoveryCodes(A.db, { tenantId: A.id, memberSub: USER })
    process.env.SECOND_FACTOR_RECOVERY = 'off'
    try {
      expect(await spendRecoveryCode(A.db, { memberSub: USER, code: codes[0]! })).toEqual({ ok: false })
    } finally {
      delete process.env.SECOND_FACTOR_RECOVERY
    }
    expect(await rows(A.id, USER)).toHaveLength(RECOVERY_CODE_COUNT)
  }, 300_000)
})

describe('concurrent uses of one code', () => {
  it('lets one succeed and issues one replacement', async () => {
    for (let round = 0; round < 5; round++) {
      await admin`DELETE FROM member_recovery_codes WHERE tenant_id = ${A.id}`
      const codes = await mintRecoveryCodes(A.db, { tenantId: A.id, memberSub: USER })
      const [x, y] = await Promise.all([
        spendRecoveryCode(A.db, { memberSub: USER, code: codes[0]! }),
        spendRecoveryCode(A.db2, { memberSub: USER, code: codes[0]! }),
      ])
      expect([x.ok, y.ok].filter(Boolean), `round ${round}: one winner`).toHaveLength(1)
      const all = await rows(A.id, USER)
      expect(all, `round ${round}: ten minted plus one replacement`).toHaveLength(RECOVERY_CODE_COUNT + 1)
      expect(all.filter((r) => r.used_at)).toHaveLength(1)
      expect((await recoverySetStatus(A.db, USER)).remaining).toBe(RECOVERY_CODE_COUNT)
    }
  }, 300_000)
})

describe('codes belonging to someone else', () => {
  it('refuses another member\'s code and issues nothing', async () => {
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${A.id}, ${OTHER}, 'other@recrepl.test', 'member')
                ON CONFLICT (tenant_id, sub) DO NOTHING`
    const theirs = await mintRecoveryCodes(A.db, { tenantId: A.id, memberSub: OTHER })
    await mintRecoveryCodes(A.db, { tenantId: A.id, memberSub: USER })
    expect(await spendRecoveryCode(A.db, { memberSub: USER, code: theirs[0]! })).toEqual({ ok: false })
    expect((await rows(A.id, OTHER)).filter((r) => r.used_at), 'their code is not spent').toHaveLength(0)
    expect(await rows(A.id, OTHER), 'nothing added to their set').toHaveLength(RECOVERY_CODE_COUNT)
    expect(await rows(A.id, USER), 'nothing added to mine').toHaveLength(RECOVERY_CODE_COUNT)
  }, 300_000)

  it('refuses another workspace\'s code for the same member id', async () => {
    const inA = await mintRecoveryCodes(A.db, { tenantId: A.id, memberSub: USER })
    await mintRecoveryCodes(B.db, { tenantId: B.id, memberSub: USER })
    expect(await spendRecoveryCode(B.db, { memberSub: USER, code: inA[0]! })).toEqual({ ok: false })
    expect((await rows(A.id, USER)).filter((r) => r.used_at)).toHaveLength(0)
    expect(await rows(A.id, USER)).toHaveLength(RECOVERY_CODE_COUNT)
    expect(await rows(B.id, USER)).toHaveLength(RECOVERY_CODE_COUNT)
    // A successful spend puts its replacement in its own workspace only.
    const ok = await spendRecoveryCode(A.db, { memberSub: USER, code: inA[0]! })
    expect(ok.ok).toBe(true)
    expect(await rows(A.id, USER)).toHaveLength(RECOVERY_CODE_COUNT + 1)
    expect(await rows(B.id, USER)).toHaveLength(RECOVERY_CODE_COUNT)
    if (ok.ok) expect(await spendRecoveryCode(B.db, { memberSub: USER, code: ok.replacement }), 'the replacement opens only its own workspace').toEqual({ ok: false })
  }, 300_000)
})
