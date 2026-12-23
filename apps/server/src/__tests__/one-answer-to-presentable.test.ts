// A passkey is bound to the host it was created on: after a domain move the rows remain but must not count.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { adminWithFactorCount, membersUnsatisfiedBy, wouldStrandTenant, presentableKinds } from '../auth/factor-policy.js'
import { startPasskeyEnrolment, startTotpEnrolment, confirmFactor } from '../auth/second-factors.js'
import { storePasskey } from '../auth/passkeys.js'
import { generateTotpSecret } from '../auth/totp.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const HERE = 'dev.localhost'
const ELSEWHERE = 'moved.example' // where the tenant used to live, before a domain move
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let db: TenantDb
const subs: string[] = []

/** An admin holding one confirmed passkey, made at `rpId`. */
async function adminWithPasskeyAt(name: string, rpId: string): Promise<string> {
  const sub = `presentable-${name}-${STAMP}`
  subs.push(sub)
  await admin`
    INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${sub}, ${`${sub}@e2e.test`}, 'admin')
    ON CONFLICT (tenant_id, sub) DO UPDATE SET role = 'admin'`
  const { factorId } = await startPasskeyEnrolment(db, { tenantId: T, memberSub: sub, label: name })
  await storePasskey(db, {
    tenantId: T, factorId,
    passkey: { credentialId: `cred-${name}-${STAMP}`, publicKey: 'pk', signCount: 0, transports: ['usb'], rpId },
  })
  await confirmFactor(db, factorId, { skip: 'test fixture' })
  return sub
}

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(T))
  // dev-user's factors are shared with other files, so clear only ours.
  await admin`DELETE FROM member_factors WHERE tenant_id = ${T} AND member_sub = 'dev-user'`.catch(() => {})
}, 180_000)

afterAll(async () => {
  await admin`
    UPDATE tenant_login_prefs SET second_factor_required = FALSE, second_factor_kinds = 'off'
    WHERE tenant_id = ${T}`.catch(() => {})
  for (const sub of subs) {
    await admin`DELETE FROM member_factors WHERE member_sub = ${sub}`.catch(() => {})
    await admin`DELETE FROM members WHERE tenant_id = ${T} AND sub = ${sub}`.catch(() => {})
  }
  await db.release(); await admin.end(); await pool.end()
}, 180_000)

describe('a key from the old host cannot be presented here', () => {
  it('does not count towards the floor', async () => {
    const moved = await adminWithPasskeyAt('moved', ELSEWHERE)

    expect(await presentableKinds(db, moved, HERE), 'the key exists and cannot answer here').toEqual([])
    expect(await adminWithFactorCount(db, HERE), 'so the tenant has no admin who can present one').toBe(0)
    // `any` accepts anything that can be presented.
    expect(await membersUnsatisfiedBy(db, 'any', HERE), 'and the sweep counts them as unprotected')
      .toContain(moved)
  }, 180_000)

  it('the same key counts at the host it was made on', async () => {
    const moved = subs.find((s) => s.includes('moved'))!
    expect(await presentableKinds(db, moved, ELSEWHERE)).toEqual(['passkey'])
    expect(await adminWithFactorCount(db, ELSEWHERE)).toBe(1)
  }, 180_000)

  it('a TOTP works at any host', async () => {
    const sub = `presentable-app-${STAMP}`
    subs.push(sub)
    await admin`
      INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${sub}, ${`${sub}@e2e.test`}, 'admin')
      ON CONFLICT (tenant_id, sub) DO UPDATE SET role = 'admin'`
    const { factorId } = await startTotpEnrolment(db, { tenantId: T, memberSub: sub, secret: generateTotpSecret() })
    await confirmFactor(db, factorId, { skip: 'test fixture' })

    expect(await presentableKinds(db, sub, HERE)).toEqual(['totp'])
    expect(await presentableKinds(db, sub, ELSEWHERE), 'a domain move does not touch it').toEqual(['totp'])
  }, 180_000)

  it('the outbound guard asks the same question', async () => {
    // `off` requires nothing, so require something.
    await admin`
      INSERT INTO tenant_login_prefs (tenant_id, second_factor_required, second_factor_kinds)
      VALUES (${T}, TRUE, 'any')
      ON CONFLICT (tenant_id) DO UPDATE SET second_factor_required = TRUE, second_factor_kinds = 'any'`
    // The only admin key belongs to the old host, so removing a factor protects nobody.
    const sub = subs.find((s) => s.includes('moved'))!
    const [row] = await admin<{ id: string }[]>`
      SELECT id FROM member_factors WHERE member_sub = ${sub} AND confirmed_at IS NOT NULL`
    expect(await wouldStrandTenant(db, { memberSub: sub, factorId: row!.id, host: HERE }),
      'the key was already unusable here').toBe(false)

    // At its own host the same key is the last way in. Delete the TOTP admin seated earlier so nobody
    // else counts.
    const app = subs.find((s2) => s2.includes('-app-'))!
    await admin`DELETE FROM member_factors WHERE member_sub = ${app}`
    expect(await wouldStrandTenant(db, { memberSub: sub, factorId: row!.id, host: ELSEWHERE }),
      'at its own host it is the last one').toBe(true)
  }, 180_000)
})
