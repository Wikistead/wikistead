import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { recordUsage, getUsage, recordThresholdAlert } from '../usage.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const DEV = 'tenant_dev'
const OTHER = 'tenant_acme'
const P = '2026-07-01' // billing-window anchor under test
const R = 'test.metric' // isolated resource id so cleanup never touches real usage

let dev: TenantDb
let other: TenantDb

beforeAll(async () => {
  await admin`DELETE FROM usage_counters WHERE resource LIKE 'test.%'` // clean slate
  await admin`DELETE FROM usage_alerts WHERE resource LIKE 'test.%'`
  dev = await acquireTenantDb(asTenant(DEV))
  other = await acquireTenantDb(asTenant(OTHER))
}, 30_000)
afterAll(async () => {
  await admin`DELETE FROM usage_counters WHERE resource LIKE 'test.%'`.catch(() => {})
  await admin`DELETE FROM usage_alerts WHERE resource LIKE 'test.%'`.catch(() => {})
  await dev.release()
  await other.release()
  await admin.end()
  await pool.end()
}, 30_000)

describe('usage ledger', () => {
  it('records an increment and reads it back', async () => {
    expect(await recordUsage(dev, R, P, 'src-a', 30)).toBe(true)
    expect(await getUsage(dev, R, P)).toBe(30)
  })

  it('counts a retried source_id once', async () => {
    expect(await recordUsage(dev, R, P, 'src-a', 30)).toBe(false) // same source: no new row
    expect(await recordUsage(dev, R, P, 'src-a', 999)).toBe(false) // a different amount is still ignored
    expect(await getUsage(dev, R, P)).toBe(30) // unchanged
  })

  it('accumulates distinct sources (SUM)', async () => {
    expect(await recordUsage(dev, R, P, 'src-b', 12)).toBe(true)
    expect(await getUsage(dev, R, P)).toBe(42) // 30 + 12
  })

  it('separates billing windows (period_start) and resources', async () => {
    await recordUsage(dev, R, '2026-08-01', 'src-c', 7) // a different period
    await recordUsage(dev, 'test.other', P, 'src-d', 5) // a different resource
    expect(await getUsage(dev, R, P)).toBe(42) // unaffected by the other period/resource
    expect(await getUsage(dev, R, '2026-08-01')).toBe(7)
    expect(await getUsage(dev, 'test.other', P)).toBe(5)
  })

  it('records a threshold alert once per resource, period and threshold', async () => {
    expect(await recordThresholdAlert(dev, R, P, 0.8)).toBe(true) // first crosser emits
    expect(await recordThresholdAlert(dev, R, P, 0.8)).toBe(false) // repeat is suppressed
    expect(await recordThresholdAlert(dev, R, P, 1.0)).toBe(true) // a different threshold still fires
    // a different tenant claims the same (resource, period, threshold) independently (RLS-scoped PK)
    expect(await recordThresholdAlert(other, R, P, 0.8)).toBe(true)
  })

  it('keeps usage separate between tenants', async () => {
    // `dev` recorded 42 for (R, P), and RLS hides it from the second tenant.
    expect(await getUsage(other, R, P)).toBe(0)
    // The PK is (tenant_id, resource, source_id), so 'src-a' is a new row for the other tenant.
    expect(await recordUsage(other, R, P, 'src-a', 4)).toBe(true)
    expect(await getUsage(other, R, P)).toBe(4) // only its own
    expect(await getUsage(dev, R, P)).toBe(42) // dev's total still untouched by the other tenant
  })
})
