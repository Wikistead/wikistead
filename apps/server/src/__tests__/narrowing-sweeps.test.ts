// Tightening the sign-in requirement (e.g. any → passkey) must also end the sessions of members who no
// longer satisfy it, not only of members with no factor at all.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'
import { storePasskey } from '../auth/passkeys.js'
import { startPasskeyEnrolment, startTotpEnrolment, confirmFactor } from '../auth/second-factors.js'
import { generateTotpSecret } from '../auth/totp.js'
import { membersUnsatisfiedBy } from '../auth/factor-policy.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const HOST = 'dev.localhost'
const ELSEWHERE = 'moved.example' // where the tenant used to live, before a domain move

let db: TenantDb
const subs: string[] = []

async function member(name: string, kind: 'passkey' | 'totp' | 'none', rpId = HOST): Promise<string> {
  const sub = `stancesweep-${name}-${STAMP}`
  subs.push(sub)
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${sub}, ${`${sub}@e2e.test`}, 'member')
              ON CONFLICT (tenant_id, sub) DO NOTHING`
  if (kind === 'none') return sub
  if (kind === 'passkey') {
    const { factorId } = await startPasskeyEnrolment(db, { tenantId: T, memberSub: sub, label: name })
    await storePasskey(db, { tenantId: T, factorId,
      passkey: { credentialId: `sw-${name}-${STAMP}`, publicKey: 'pk', signCount: 0, transports: [], rpId } })
    await confirmFactor(db, factorId, { skip: 'test fixture' })
    return sub
  }
  const { factorId } = await startTotpEnrolment(db, { tenantId: T, memberSub: sub, secret: generateTotpSecret(), label: name })
  await confirmFactor(db, factorId, { skip: 'test fixture' })
  return sub
}

beforeAll(async () => {
  db = await acquireTenantDb({ id: T, slug: T, plan: 'business', isolation: 'logical' } as Tenant)
}, 180_000)

afterAll(async () => {
  for (const s of subs) {
    await admin`DELETE FROM member_factors WHERE member_sub = ${s}`.catch(() => {})
    await admin`DELETE FROM members WHERE tenant_id = ${T} AND sub = ${s}`.catch(() => {})
  }
  await db.release(); await admin.end(); await pool.end()
}, 180_000)

describe('narrowing sweeps the members the new stance refuses', () => {
  it('a TOTP holder is swept by `passkey`, and not by `any`', async () => {
    const coded = await member('coded', 'totp')
    const keyed = await member('keyed', 'passkey')

    const byPasskey = await membersUnsatisfiedBy(db, 'passkey', HOST)
    expect(byPasskey, 'an authenticator app satisfies a passkey-only stance').toContain(coded)
    expect(byPasskey, 'a key holder was swept by the stance their key satisfies').not.toContain(keyed)

    const byAny = await membersUnsatisfiedBy(db, 'any', HOST)
    expect(byAny, 'any accepts a TOTP holder').not.toContain(coded)
    expect(byAny, '…and the key holder too').not.toContain(keyed)
  }, 180_000)

  it('a key holder is swept by `totp`', async () => {
    const keyed = await member('keyed2', 'passkey')
    const coded = await member('coded2', 'totp')
    const byTotp = await membersUnsatisfiedBy(db, 'totp', HOST)
    expect(byTotp, 'a key does not satisfy an authenticator-app stance').toContain(keyed)
    expect(byTotp, 'an authenticator app does').not.toContain(coded)
  }, 180_000)

  it('a key registered for the old host is swept', async () => {
    // After a domain move the row remains but can no longer be used to sign in.
    const stranded = await member('stranded', 'passkey', ELSEWHERE)
    expect(await membersUnsatisfiedBy(db, 'passkey', HOST),
      'a key that cannot be presented here still satisfied the stance').toContain(stranded)
    // On its own host the same key satisfies the requirement.
    expect(await membersUnsatisfiedBy(db, 'passkey', ELSEWHERE),
      'the same key, at its own host, does not need sweeping').not.toContain(stranded)
  }, 180_000)

  it('`off` sweeps nobody at all', async () => {
    // `off` means no requirement. It is different from an empty set of accepted factors.
    await member('nothing', 'none')
    expect(await membersUnsatisfiedBy(db, 'off', HOST)).toEqual([])
  }, 180_000)

  it('a member with no factor is swept by every requiring stance', async () => {
    const bare = await member('bare', 'none')
    for (const stance of ['any', 'passkey', 'totp'] as const) {
      expect(await membersUnsatisfiedBy(db, stance, HOST), `${stance} left somebody with nothing signed in`)
        .toContain(bare)
    }
  }, 180_000)
})
