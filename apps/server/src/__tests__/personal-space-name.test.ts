// The personal space's initial name follows the tenant default language, and an existing space is
// never renamed. A fresh stack has no tenant_settings row, so the first write here upserts it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { tenantDefaultLang, personalSpaceName } from '../auth/session.js'
import { ensurePersonalSpace } from '../routes/spaces.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
let tenant: Tenant
let db: TenantDb
const SUB = `psname-${Date.now().toString(36)}`

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
}, 30_000)

afterAll(async () => {
  await admin`INSERT INTO tenant_settings (tenant_id, default_lang) VALUES (${tenant.id}, NULL)
              ON CONFLICT (tenant_id) DO UPDATE SET default_lang = NULL`
  await admin`DELETE FROM spaces WHERE personal_owner_sub = ${SUB}`
  await db.release()
  await pool.end()
  await admin.end()
}, 30_000)

describe('personalSpaceName (pure)', () => {
  it('composes per language, with per-language empty-name fallbacks', () => {
    expect(personalSpaceName('Alex', 'ja')).toBe('Alexのスペース')
    expect(personalSpaceName('Alex', 'en')).toBe("Alex's Space")
    expect(personalSpaceName('', 'ja')).toBe('マイスペース')
    expect(personalSpaceName('', 'en')).toBe('Personal Space')
  })
})

describe('tenantDefaultLang + first-login naming (real PG)', () => {
  it("falls back to 'en' for unset or unknown values and keeps 'ja'", async () => {
    await admin`INSERT INTO tenant_settings (tenant_id, default_lang) VALUES (${tenant.id}, NULL)
                ON CONFLICT (tenant_id) DO UPDATE SET default_lang = NULL`
    expect(await tenantDefaultLang(db)).toBe('en')
    await admin`UPDATE tenant_settings SET default_lang = 'ja' WHERE tenant_id = ${tenant.id}`
    expect(await tenantDefaultLang(db)).toBe('ja')
    await admin`UPDATE tenant_settings SET default_lang = 'xx' WHERE tenant_id = ${tenant.id}`
    expect(await tenantDefaultLang(db)).toBe('en')
  })

  it('creates 「Xのスペース」 on a ja-tenant first login and never renames it on later logins', async () => {
    await admin`UPDATE tenant_settings SET default_lang = 'ja' WHERE tenant_id = ${tenant.id}`
    const name = personalSpaceName('Alex', await tenantDefaultLang(db))
    // Only a workspace still owed its creator's personal space makes one.
    await admin`UPDATE tenants SET personal_space_pending = true WHERE id = ${tenant.id}`
    await ensurePersonalSpace(db, fgaClient, { tenantId: tenant.id, userId: SUB, name, plan: tenant.plan, role: 'admin' })
    const [row] = await admin<{ name: string }[]>`SELECT name FROM spaces WHERE personal_owner_sub = ${SUB}`
    expect(row?.name).toBe('Alexのスペース')

    // The tenant flips to en and the member logs in again: the existing space keeps its name.
    await admin`INSERT INTO tenant_settings (tenant_id, default_lang) VALUES (${tenant.id}, NULL)
                ON CONFLICT (tenant_id) DO UPDATE SET default_lang = NULL`
    const name2 = personalSpaceName('Alex', await tenantDefaultLang(db))
    expect(name2).toBe("Alex's Space")
    await ensurePersonalSpace(db, fgaClient, { tenantId: tenant.id, userId: SUB, name: name2, plan: tenant.plan, role: 'admin' })
    const [row2] = await admin<{ name: string }[]>`SELECT name FROM spaces WHERE personal_owner_sub = ${SUB}`
    expect(row2?.name).toBe('Alexのスペース') // never renamed after creation
  })
})
