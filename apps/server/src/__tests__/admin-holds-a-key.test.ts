// `anAdminHoldsAKey` against real Postgres. The rules are unit-tested with a stub that cannot catch
// a wrong column name, so the query itself runs here. Uses its own tenant so counts are exact.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { anAdminHoldsAKey } from '../auth/login-methods.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_tadminkey'
const A = 'tadminkey-admin'      // administrator, holds a password, exempt
const A2 = 'tadminkey-admin2'    // administrator with a password and no exemption
const M = 'tadminkey-member'     // ordinary member, holds a password
const D = 'tadminkey-dead'       // administrator, holds a password, deactivated
const HASH = 'scrypt$notused'

let db: TenantDb

beforeAll(async () => {
  await admin`INSERT INTO tenants (id, slug, plan) VALUES (${T}, 'tadminkey', 'free') ON CONFLICT (slug) DO NOTHING`
  await admin`DELETE FROM sso_exemptions WHERE tenant_id = ${T}`
  await admin`DELETE FROM local_credentials WHERE tenant_id = ${T}`
  await admin`DELETE FROM members WHERE tenant_id = ${T}`
  for (const [sub, role, dead] of [[A, 'admin', false], [A2, 'admin', false], [M, 'member', false], [D, 'admin', true]] as const) {
    await admin`INSERT INTO members (tenant_id, sub, email, role, deactivated_at)
                VALUES (${T}, ${sub}, ${sub + '@tadminkey.test'}, ${role}, ${dead ? admin`now()` : null})`
  }
  for (const sub of [A, A2, M, D]) {
    await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
                VALUES (${T}, ${sub}, ${sub + '@tadminkey.test'}, ${HASH})`
  }
  await admin`INSERT INTO sso_exemptions (tenant_id, member_sub, created_by) VALUES (${T}, ${A}, 'test')`
  db = await acquireTenantDb({ id: T, slug: 'tadminkey', plan: 'free', isolation: 'logical' } as Tenant)
})

afterAll(async () => {
  await admin`DELETE FROM sso_exemptions WHERE tenant_id = ${T}`
  await admin`DELETE FROM local_credentials WHERE tenant_id = ${T}`
  await admin`DELETE FROM members WHERE tenant_id = ${T}`
  await db?.release?.()
  await admin.end()
  await pool.end()
})

describe('anAdminHoldsAKey on a real database', () => {
  it('runs against the real schema', async () => {
    await expect(anAdminHoldsAKey(db)).resolves.toBe(true)
  })

  it('does not count a member with a password as an administrator', async () => {
    // Demote both active administrators, so only M and the deactivated D still have passwords.
    await admin`UPDATE members SET role = 'member' WHERE tenant_id = ${T} AND sub IN (${A}, ${A2})`
    try {
      await expect(anAdminHoldsAKey(db), 'member not counted').resolves.toBe(false)
    } finally {
      await admin`UPDATE members SET role = 'admin' WHERE tenant_id = ${T} AND sub IN (${A}, ${A2})`
    }
  })

  it('a deactivated administrator does not hold a key', async () => {
    await admin`DELETE FROM local_credentials WHERE tenant_id = ${T} AND member_sub IN (${A}, ${A2})`
    try {
      // Only D is left with a credential, and D is deactivated.
      await expect(anAdminHoldsAKey(db), 'deactivated administrator not counted').resolves.toBe(false)
    } finally {
      for (const sub of [A, A2]) {
        await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
                    VALUES (${T}, ${sub}, ${sub + '@tadminkey.test'}, ${HASH})`
      }
    }
  })

  it('`without` excludes one member from the check', async () => {
    await expect(anAdminHoldsAKey(db, { without: A })).resolves.toBe(true)   // A2 is still there
    await admin`DELETE FROM local_credentials WHERE tenant_id = ${T} AND member_sub = ${A2}`
    try {
      await expect(anAdminHoldsAKey(db, { without: A }), 'no other key holder').resolves.toBe(false)
      await expect(anAdminHoldsAKey(db), 'A still counts without the option').resolves.toBe(true)
    } finally {
      await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
                  VALUES (${T}, ${A2}, ${A2 + '@tadminkey.test'}, ${HASH})`
    }
  })

  it('`exemptOnly` counts only exempt administrators', async () => {
    // postgres.js adds the conditional join at send time, so the stub never sees it.
    // A and A2 both have passwords, and only A is exempt.
    await expect(anAdminHoldsAKey(db, { exemptOnly: true })).resolves.toBe(true)
    await admin`DELETE FROM sso_exemptions WHERE tenant_id = ${T} AND member_sub = ${A}`
    try {
      await expect(anAdminHoldsAKey(db, { exemptOnly: true }), 'no exempt key holder').resolves.toBe(false)
      await expect(anAdminHoldsAKey(db), 'all administrators still count without the option').resolves.toBe(true)
    } finally {
      await admin`INSERT INTO sso_exemptions (tenant_id, member_sub, created_by) VALUES (${T}, ${A}, 'test')`
    }
  })
})
