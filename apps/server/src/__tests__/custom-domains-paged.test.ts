import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { listCustomDomains } from '../routes/custom-domains.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const N = 7
const PAGE = 3
const DOMAINS = Array.from({ length: N }, (_, i) => `cdpaged-${STAMP}-${String(i).padStart(2, '0')}.example.test`)

let tenant: Tenant, db: TenantDb

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  for (const d of DOMAINS) {
    await admin`
      INSERT INTO custom_domains (tenant_id, domain, verification_token, status)
      VALUES (${tenant.id}, ${d}, ${`tok-${d}`}, 'pending')
      ON CONFLICT DO NOTHING`
  }
}, 300_000)

afterAll(async () => {
  await admin`DELETE FROM custom_domains WHERE tenant_id = ${tenant.id} AND domain LIKE ${`cdpaged-${STAMP}-%`}`.catch(() => {})
  await db.release(); await pool.end({ timeout: 5 }); await admin.end()
}, 300_000)

const mine = (ds: string[]) => ds.filter((d) => d.startsWith(`cdpaged-${STAMP}-`))

describe('custom-domain list paging', () => {
  it('one response does not carry every domain', async () => {
    const first = await listCustomDomains(db, { limit: PAGE })
    expect(first.domains.length).toBe(PAGE)
    expect(first.nextCursor, 'expected a next cursor').toBeTruthy()
  }, 300_000)

  it('paging returns every domain once, in name order', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 50; guard++) {
      const page = await listCustomDomains(db, { limit: PAGE, ...(cursor ? { cursor } : {}) })
      seen.push(...page.domains.map((d) => d.domain))
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    const ours = mine(seen)
    const repeats = ours.filter((s, i) => ours.indexOf(s) !== i)
    expect(repeats, `returned twice: ${[...new Set(repeats)].join(', ')}`).toEqual([])
    expect(ours, 'domains are out of order').toEqual([...DOMAINS].sort())
  }, 300_000)

  it('each returned row carries its passkey count', async () => {
    const page = await listCustomDomains(db, { limit: PAGE })
    expect(page.domains.length).toBe(PAGE)
    for (const d of page.domains) {
      expect(typeof d.passkeysStranded, 'the passkey count is present').toBe('number')
    }
  }, 300_000)

  it('the last page has no next cursor', async () => {
    const last = await listCustomDomains(db, { limit: 1000 })
    expect(last.nextCursor).toBeNull()
  }, 300_000)
})
