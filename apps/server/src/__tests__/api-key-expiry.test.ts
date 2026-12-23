import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { verifyApiKey } from '../api-key-auth.js'
import { createApiKey, getApiKeyMaxAgeDays, setApiKeyMaxAgeDays } from '../routes/api-keys.js'
import { fgaClient } from '@wikistead/authz'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let db: TenantDb

beforeAll(async () => { db = await acquireTenantDb(asTenant(T)) }, 120_000)
afterAll(async () => {
  await admin`DELETE FROM api_keys WHERE tenant_id = ${T} AND name LIKE ${`keyexp-%`}`.catch(() => {})
  await admin`UPDATE tenant_settings SET api_key_max_age_days = NULL WHERE tenant_id = ${T}`.catch(() => {})
  await db.release(); await admin.end(); await pool.end()
}, 60_000)

const mint = (name: string, expiresInDays: number | null = null) =>
  createApiKey(db, { tenantId: T, plan: 'business', ownerUserId: OWNER, name: `keyexp-${name}-${STAMP}`, expiresInDays })

describe('API key expiry', () => {
  it('authenticates a key with no expiry', async () => {
    const k = await mint('forever')
    expect(k.expiresAt, 'no expiry').toBeNull()
    const r = await verifyApiKey(k.plaintext, T)
    expect(r && 'sub' in r ? r.sub : null, 'authenticates').toBe(OWNER)
  }, 60_000)

  it('authenticates a key with a future expiry', async () => {
    const k = await mint('future', 30)
    expect(k.expiresAt, 'expiry returned').toBeTruthy()
    const r = await verifyApiKey(k.plaintext, T)
    expect(r && 'sub' in r ? r.sub : null).toBe(OWNER)
  }, 60_000)

  it('rejects a key whose expiry has passed', async () => {
    const k = await mint('past', 30)
    await admin`UPDATE api_keys SET expires_at = now() - interval '1 minute' WHERE id = ${k.id}`
    const r = await verifyApiKey(k.plaintext, T)
    expect(r && 'sub' in r, 'an expired key does not authenticate').toBeFalsy()
    expect(r && 'expired' in r, 'reported as expired for logging').toBe(true)
  }, 60_000)

  it('gives the caller the same answer for expired and revoked keys', async () => {
    // Only the log distinguishes them. A different response would confirm the key once existed.
    const expired = await mint('shape-a', 30)
    await admin`UPDATE api_keys SET expires_at = now() - interval '1 hour' WHERE id = ${expired.id}`
    const revoked = await mint('shape-b')
    await admin`UPDATE api_keys SET revoked_at = now() WHERE id = ${revoked.id}`
    const e = await verifyApiKey(expired.plaintext, T)
    const r = await verifyApiKey(revoked.plaintext, T)
    expect(e && 'sub' in e, 'an expired key does not authenticate').toBeFalsy()
    expect(r, 'a revoked key does not authenticate').toBeNull()
    // The route turns both into the same 401.
    expect(e && 'expired' in e, 'expired is known for logging').toBe(true)
  }, 60_000)
})

describe("the tenant's ceiling on how long a key may live", () => {
  it('has no maximum by default', async () => {
    expect(await getApiKeyMaxAgeDays(db)).toBeNull()
  }, 60_000)

  it('allows lifetimes under the maximum and refuses longer ones', async () => {
    await setApiKeyMaxAgeDays(db, fgaClient, { tenantId: T, userId: OWNER, maxAgeDays: 7 })
    try {
      const ok = await mint('under', 3)
      expect(ok.expiresAt, 'a request inside the ceiling is granted').toBeTruthy()
      // The request is refused, so the caller is never handed a silently shortened lifetime.
      await expect(mint('over', 3650), 'asking for longer is refused').rejects.toMatchObject({ statusCode: 403, code: 'expiry_capped' })
      await expect(mint('none-under-cap', null), 'no expiry is also refused').rejects.toMatchObject({ code: 'expiry_capped' })
    } finally {
      await setApiKeyMaxAgeDays(db, fgaClient, { tenantId: T, userId: OWNER, maxAgeDays: null })
    }
  }, 120_000)

  it('refuses an invalid lifetime without writing anything', async () => {
    await expect(mint('bad', 0), 'zero days').rejects.toMatchObject({ statusCode: 400, code: 'invalid_expiry' })
    await expect(mint('bad2', 1.5), 'a fraction of a day').rejects.toMatchObject({ code: 'invalid_expiry' })
    const [row] = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM api_keys WHERE name LIKE ${`keyexp-bad%`}`
    expect(row!.n, 'nothing written').toBe(0)
  }, 60_000)
})
