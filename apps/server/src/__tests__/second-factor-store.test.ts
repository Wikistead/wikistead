// The raw row is read through the admin pool so that encryption is visible.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'
import {
  startTotpEnrolment, totpSecretFor, confirmFactor, listFactors, hasConfirmedFactor,
  spendTotpCounter, markFactorUsed, deleteFactor, deleteAllFactors,
} from '../auth/second-factors.js'
import { generateTotpSecret } from '../auth/totp.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const OTHER = 'tenant_acme'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)

let db: TenantDb
let other: TenantDb
const subs: string[] = []

/** A seated member, required by the factor's FK. */
async function member(tenantId: string, name: string): Promise<string> {
  const sub = `factorstore-${name}-${STAMP}`
  subs.push(sub)
  await adminPool`
    INSERT INTO members (tenant_id, sub, email, role)
    VALUES (${tenantId}, ${sub}, ${`${sub}@e2e.test`}, 'member')
    ON CONFLICT DO NOTHING`
  return sub
}

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  other = await acquireTenantDb(asTenant(OTHER))
}, 120_000)

afterAll(async () => {
  // Factors cascade with the member, so delete the member row this file created.
  for (const sub of subs) {
    await adminPool`DELETE FROM member_factors WHERE member_sub = ${sub}`.catch(() => {})
    await adminPool`DELETE FROM members WHERE sub = ${sub}`.catch(() => {})
  }
  await db.release(); await other.release(); await adminPool.end(); await pool.end()
}, 120_000)

describe('encryption at rest', () => {
  it('does not put the plaintext in the column', async () => {
    // Read through the admin pool.
    const sub = await member(TENANT, 'enc')
    const secret = generateTotpSecret()
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: sub, secret })

    const [raw] = await adminPool<{ secret_enc: string }[]>`
      SELECT secret_enc FROM member_totp_secrets WHERE factor_id = ${factorId}`
    expect(raw, 'row expected').toBeTruthy()
    expect(raw!.secret_enc, 'column should not equal the secret').not.toBe(secret)
    expect(raw!.secret_enc, 'column should not contain the secret').not.toContain(secret)
    // nor is it base64 of the plaintext
    expect(Buffer.from(raw!.secret_enc, 'base64').toString('utf8'), 'should not be plain base64').not.toContain(secret)
  }, 120_000)

  it('returns the decrypted secret for verification', async () => {
    // Unlike passwords, which are hashed.
    const sub = await member(TENANT, 'roundtrip')
    const secret = generateTotpSecret()
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: sub, secret })
    expect(await totpSecretFor(db, factorId)).toBe(secret)
  }, 120_000)

  it('produces different ciphertexts for the same secret', async () => {
    // AES-GCM with a fresh IV; a fixed IV would reveal when two people enrolled the same secret.
    const a = await member(TENANT, 'iv-a')
    const b = await member(TENANT, 'iv-b')
    const secret = generateTotpSecret()
    const one = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: a, secret })
    const two = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: b, secret })
    const rows = await adminPool<{ secret_enc: string }[]>`
      SELECT secret_enc FROM member_totp_secrets WHERE factor_id IN (${one.factorId}, ${two.factorId})`
    expect(rows.length).toBe(2)
    expect(rows[0]!.secret_enc).not.toBe(rows[1]!.secret_enc)
  }, 120_000)

  it('returns null for a missing factor', async () => {
    expect(await totpSecretFor(db, '00000000-0000-0000-0000-000000000000')).toBeNull()
  }, 120_000)
})

describe('unconfirmed enrolments', () => {
  it('are listed as unfinished and do not satisfy a policy', async () => {
    // Pending rows stay visible because the enrolment cap counts them and the member must be able to
    // delete them.
    const sub = await member(TENANT, 'pending')
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: sub, secret: generateTotpSecret() })

    const listed = await listFactors(db, sub)
    expect(listed.map((f) => f.id), 'visible, so it can be cleared').toEqual([factorId])
    expect(listed[0]!.confirmedAt, 'should be unconfirmed').toBeNull()
    expect(await hasConfirmedFactor(db, sub), 'and nothing a policy may count').toBe(false)
  }, 120_000)

  it('become factors once confirmed', async () => {
    const sub = await member(TENANT, 'confirmed')
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: sub, secret: generateTotpSecret(), label: 'work phone' })

    expect(await confirmFactor(db, factorId, { skip: 'test fixture' })).toBe(true)
    expect(await hasConfirmedFactor(db, sub)).toBe(true)
    const list = await listFactors(db, sub)
    expect(list.length).toBe(1)
    expect(list[0]!.kind).toBe('totp')
    expect(list[0]!.label, 'label').toBe('work phone')
    expect(list[0]!.confirmedAt).toBeTruthy()
  }, 120_000)

  it('refuses a second confirmation', async () => {
    // A second confirm would change the recorded enrolment time.
    const sub = await member(TENANT, 'twice')
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: sub, secret: generateTotpSecret() })
    expect(await confirmFactor(db, factorId, { skip: 'test fixture' })).toBe(true)
    const [first] = await adminPool<{ confirmed_at: Date }[]>`
      SELECT confirmed_at FROM member_factors WHERE id = ${factorId}`

    expect(await confirmFactor(db, factorId, { skip: 'test fixture' }), 'the second one has nothing to do').toBe(false)
    const [again] = await adminPool<{ confirmed_at: Date }[]>`
      SELECT confirmed_at FROM member_factors WHERE id = ${factorId}`
    expect(again!.confirmed_at.getTime()).toBe(first!.confirmed_at.getTime())
  }, 120_000)

  it('allows several factors per member', async () => {
    const sub = await member(TENANT, 'several')
    for (const label of ['phone', 'yubikey', 'laptop']) {
      const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: sub, secret: generateTotpSecret(), label })
      await confirmFactor(db, factorId, { skip: 'test fixture' })
    }
    expect((await listFactors(db, sub)).map((f) => f.label)).toEqual(['phone', 'yubikey', 'laptop'])
  }, 120_000)
})

describe('counter replay', () => {
  it('refuses the same step twice and an older step after a newer one', async () => {
    // The comparison and write are one statement so this also holds under concurrency. Only the
    // sequential case is tested here.
    const sub = await member(TENANT, 'replay')
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: sub, secret: generateTotpSecret() })

    expect(await spendTotpCounter(db, factorId, 100), 'the first use').toBe(true)
    expect(await spendTotpCounter(db, factorId, 100), 'the same code again').toBe(false)
    expect(await spendTotpCounter(db, factorId, 99), 'a code from the step before').toBe(false)
    expect(await spendTotpCounter(db, factorId, 101), 'the next step').toBe(true)
  }, 120_000)

  it('records use without gating on it', async () => {
    const sub = await member(TENANT, 'used')
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: sub, secret: generateTotpSecret() })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    expect((await listFactors(db, sub))[0]!.lastUsedAt, 'nothing yet').toBeNull()
    await markFactorUsed(db, factorId)
    expect((await listFactors(db, sub))[0]!.lastUsedAt).toBeTruthy()
  }, 120_000)
})

describe('removal', () => {
  it('deletes the secret', async () => {
    const sub = await member(TENANT, 'remove')
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: sub, secret: generateTotpSecret() })
    expect(await deleteFactor(db, sub, factorId, { skip: 'test fixture' })).toBe(true)

    const detail = await adminPool`SELECT 1 FROM member_totp_secrets WHERE factor_id = ${factorId}`
    expect(detail.length, 'detail row should be deleted').toBe(0)
  }, 120_000)

  it('does not remove another member\'s factor by id', async () => {
    // Without this check a factor id would be enough to delete it.
    const mine = await member(TENANT, 'mine')
    const theirs = await member(TENANT, 'theirs')
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: theirs, secret: generateTotpSecret() })

    expect(await deleteFactor(db, mine, factorId, { skip: 'test fixture' }), 'guessing an id is not enough').toBe(false)
    expect(await adminPool`SELECT 1 FROM member_factors WHERE id = ${factorId}`).toHaveLength(1)
  }, 120_000)

  it('removes all factors at once (used by reset and deletion)', async () => {
    const sub = await member(TENANT, 'all')
    for (let i = 0; i < 3; i++) {
      await startTotpEnrolment(db, { tenantId: TENANT, memberSub: sub, secret: generateTotpSecret() })
    }
    expect(await deleteAllFactors(db, sub, { skip: 'test fixture' })).toBe(3)
    expect(await hasConfirmedFactor(db, sub)).toBe(false)
  }, 120_000)
})

describe('tenant isolation', () => {
  it('another tenant cannot see or delete a factor', async () => {
    const sub = await member(TENANT, 'iso')
    const { factorId } = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: sub, secret: generateTotpSecret() })
    await confirmFactor(db, factorId, { skip: 'test fixture' })

    // Same sub through the other tenant's connection. RLS does the filtering.
    expect(await listFactors(other, sub), 'not visible from tenant_acme').toEqual([])
    expect(await hasConfirmedFactor(other, sub)).toBe(false)
    expect(await totpSecretFor(other, factorId), 'nor is the secret').toBeNull()
    expect(await deleteFactor(other, sub, factorId, { skip: 'test fixture' }), 'nor can it be deleted').toBe(false)

    expect(await hasConfirmedFactor(db, sub), 'and it is still there for its own tenant').toBe(true)
  }, 120_000)
})
