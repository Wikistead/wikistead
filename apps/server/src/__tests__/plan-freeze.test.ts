import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { establishMemberSession } from '../auth/session.js'
import { reconcilePlans } from '../scripts/plan-reconcile.js'
import { UNLIMITED, registerEntitlementsResolver, resetEntitlementsResolver } from '@wikistead/entitlements'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const SUBS = ['frz-old', 'frz-mid', 'frz-new'] // inserted oldest→newest
let db: TenantDb, savedPlan = 'free'

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  const [t] = await admin<{ plan: string }[]>`SELECT plan FROM tenants WHERE id = ${TENANT}`
  savedPlan = t.plan
  // Three non-admin members with staggered created_at (oldest first).
  for (let i = 0; i < SUBS.length; i++) {
    await admin`INSERT INTO members (tenant_id, sub, role, created_at) VALUES (${TENANT}, ${SUBS[i]}, 'member', now() + make_interval(secs => ${i}))
                ON CONFLICT (tenant_id, sub) DO UPDATE SET role = 'member', deactivated_at = NULL`
  }
}, 30_000)
afterEach(() => resetEntitlementsResolver())
afterAll(async () => {
  resetEntitlementsResolver()
  await admin`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub = ANY(${admin.array(SUBS)})`.catch(() => {})
  await admin`UPDATE tenants SET plan = ${savedPlan}, pending_plan = NULL, pending_plan_at = NULL WHERE id = ${TENANT}`.catch(() => {})
  await admin`UPDATE members SET deactivated_at = NULL WHERE tenant_id = ${TENANT}`.catch(() => {})
  await db.release(); await admin.end(); await valkey.quit(); await pool.end()
}, 30_000)

describe('seat freeze on downgrade commit', () => {
  it('deactivates over-cap members newest first, protects admins, deletes nothing', async () => {
    // freezeSeatOverage counts every active member of the shared tenant_dev, so maxSeats is the existing
    // active population + 1: only the oldest of the three test members stays active.
    const [{ admins: baseAdmins, nonAdmins: baseNonAdmins }] = await admin<{ admins: number; nonAdmins: number }[]>`
      SELECT
        count(*) FILTER (WHERE role = 'admin')::int AS admins,
        count(*) FILTER (WHERE role != 'admin')::int AS "nonAdmins"
      FROM members WHERE tenant_id = ${TENANT} AND deactivated_at IS NULL AND sub != ALL(${admin.array(SUBS)})
    `
    const maxSeats = baseAdmins + baseNonAdmins + 1 // room for every pre-existing active member + frz-old
    registerEntitlementsResolver(() => ({ ...UNLIMITED, maxSeats }))
    await admin`UPDATE members SET deactivated_at = NULL WHERE tenant_id = ${TENANT} AND sub = ANY(${admin.array(SUBS)})`
    await admin`UPDATE tenants SET plan = 'pro', pending_plan = 'free', pending_plan_at = now() WHERE id = ${TENANT}`

    await reconcilePlans(admin, { graceSeconds: 0 }) // commit + freeze

    const rows = await admin<{ sub: string; deactivated_at: Date | null }[]>`
      SELECT sub, deactivated_at FROM members WHERE tenant_id = ${TENANT} AND sub = ANY(${admin.array(SUBS)}) ORDER BY created_at ASC`
    expect(rows.map((r) => r.deactivated_at === null)).toEqual([true, false, false]) // oldest kept, newer 2 frozen
    // Admin (dev-user) is never frozen.
    const [adminRow] = await admin<{ deactivated_at: Date | null }[]>`SELECT deactivated_at FROM members WHERE tenant_id = ${TENANT} AND sub = 'dev-user'`
    expect(adminRow.deactivated_at).toBeNull()
    // Nothing deleted: all three rows still exist (data kept, reversible).
    expect(rows).toHaveLength(3)
  })

  it('refuses a session to a deactivated member with 403 and restores login once cleared', async () => {
    await admin`UPDATE members SET deactivated_at = now() WHERE tenant_id = ${TENANT} AND sub = 'dev-user'`
    try {
      await expect(establishMemberSession({ db, fga: fgaClient, valkey }, { id: TENANT, plan: 'free', seatQuantity: null }, { sub: 'dev-user' }))
        .rejects.toMatchObject({ statusCode: 403, code: 'member_deactivated' })
    } finally {
      await admin`UPDATE members SET deactivated_at = NULL WHERE tenant_id = ${TENANT} AND sub = 'dev-user'`
    }
    // Reactivated → a session is created again.
    const sid = await establishMemberSession({ db, fga: fgaClient, valkey }, { id: TENANT, plan: 'free', seatQuantity: null }, { sub: 'dev-user' })
    expect(typeof sid).toBe('string')
  })
})
