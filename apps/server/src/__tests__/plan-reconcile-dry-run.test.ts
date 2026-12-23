// `reconcilePlans` dry-run mode and count reporting. A preview matters because domain revocation is
// irreversible.
import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest'
import postgres from 'postgres'
import { reconcilePlans, printReconcileReport } from '../scripts/plan-reconcile.js'
import { UNLIMITED, registerEntitlementsResolver, resetEntitlementsResolver } from '@wikistead/entitlements'
import { pool } from '../db/pool.js'
import { privateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
let t: Awaited<ReturnType<typeof privateTenant>>

const seedMember = (sub: string, role: 'admin' | 'member' = 'member') =>
  admin`INSERT INTO members (tenant_id, sub, role) VALUES (${t.id}, ${sub}, ${role})
        ON CONFLICT (tenant_id, sub) DO UPDATE SET role = ${role}, deactivated_at = NULL`
const seedDomain = (domain: string) =>
  admin`INSERT INTO custom_domains (tenant_id, domain, status, verification_token, verified_at, source)
        VALUES (${t.id}, ${domain}, 'verified', 'tok', now(), 'dns')`
// Backdated past the default 7-day grace, so it is due.
const downgradeTo = (plan: string) =>
  admin`UPDATE tenants SET plan = 'team', pending_plan = ${plan}, pending_plan_at = now() - interval '30 days' WHERE id = ${t.id}`

beforeAll(async () => { t = await privateTenant(admin, 'plandry') }, 60_000)
afterEach(async () => {
  resetEntitlementsResolver()
  await admin`DELETE FROM custom_domains WHERE tenant_id = ${t.id}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${t.id} AND role <> 'admin'`.catch(() => {})
  await admin`UPDATE members SET deactivated_at = NULL, deactivation_reason = NULL WHERE tenant_id = ${t.id}`.catch(() => {})
  await admin`UPDATE tenants SET plan = 'team', pending_plan = NULL, pending_plan_at = NULL, custom_domain = NULL WHERE id = ${t.id}`.catch(() => {})
})
afterAll(async () => { await t.dispose(); await admin.end(); await pool.end() }, 60_000)

describe('reconcilePlans with dryRun previews without writing', () => {
  it('reports what would commit, freeze and revoke without changing any row', async () => {
    registerEntitlementsResolver(() => ({ ...UNLIMITED, maxSeats: 0, customDomain: false }))
    await seedMember('plandry-a')
    await seedDomain('preview.plandry.test')
    await downgradeTo('free')

    const r = await reconcilePlans(admin, { dryRun: true })

    expect(r.dryRun).toBe(true)
    expect(r.committed).toBeGreaterThanOrEqual(1)
    expect(r.seatsFrozen).toBeGreaterThanOrEqual(1)
    expect(r.domainsRevoked).toContain('preview.plandry.test')

    const tenantRow = (await admin<{ plan: string; pending_plan: string | null }[]>`SELECT plan, pending_plan FROM tenants WHERE id = ${t.id}`)[0]!
    expect(tenantRow, 'the plan commit itself did not happen').toEqual({ plan: 'team', pending_plan: 'free' })
    const member = (await admin<{ deactivated_at: Date | null }[]>`SELECT deactivated_at FROM members WHERE tenant_id = ${t.id} AND sub = 'plandry-a'`)[0]!
    expect(member.deactivated_at, 'the seat freeze did not happen').toBeNull()
    const domainRows = await admin<{ domain: string }[]>`SELECT domain FROM custom_domains WHERE tenant_id = ${t.id}`
    expect(domainRows.map((row) => row.domain), 'the domain was not actually revoked').toContain('preview.plandry.test')
  })

  it('a real (non-dryRun) run against the same fixture actually commits, freezes, and revokes', async () => {
    registerEntitlementsResolver(() => ({ ...UNLIMITED, maxSeats: 0, customDomain: false }))
    await seedMember('plandry-b')
    await seedDomain('real.plandry.test')
    await downgradeTo('free')

    const r = await reconcilePlans(admin, {})

    expect(r.dryRun).toBe(false)
    expect(r.committed).toBeGreaterThanOrEqual(1)
    const tenantRow = (await admin<{ plan: string }[]>`SELECT plan FROM tenants WHERE id = ${t.id}`)[0]!
    expect(tenantRow.plan).toBe('free')
    const member = (await admin<{ deactivated_at: Date | null }[]>`SELECT deactivated_at FROM members WHERE tenant_id = ${t.id} AND sub = 'plandry-b'`)[0]!
    expect(member.deactivated_at).not.toBeNull()
    const domainRows = await admin<{ domain: string }[]>`SELECT domain FROM custom_domains WHERE tenant_id = ${t.id}`
    expect(domainRows.map((row) => row.domain)).not.toContain('real.plandry.test')
  })
})

describe('reconcilePlans refuses a non-privileged "admin" connection', () => {
  it('throws rather than silently freezing/revoking nothing against an unprivileged connection', async () => {
    // `pool` (the app role) stands in for DATABASE_ADMIN_URL falling back to DATABASE_URL. The guard
    // lives in reconcilePlans, so the CLI entry point is protected too.
    await expect(reconcilePlans(pool, {})).rejects.toThrow(/does not bypass row-level security/)
  })
})

describe('printReconcileReport prints every count unconditionally, zero included', () => {
  it('a run with nothing due still prints all four count lines, not only the non-zero ones', () => {
    const lines: string[] = []
    printReconcileReport(
      { committed: 0, grantsSettled: 0, seatsFrozen: 0, domainsRevoked: [], domainsExempted: 0, resolverRegistered: true, dryRun: false },
      (m) => lines.push(m),
    )
    expect(lines.some((l) => l.includes('committed 0'))).toBe(true)
    expect(lines.some((l) => l.includes('froze 0'))).toBe(true)
    expect(lines.some((l) => l.includes('revoked 0'))).toBe(true)
    expect(lines.some((l) => l.includes('exempted 0'))).toBe(true)
  })

  it('dryRun report uses would-verbs, not past-tense, so a preview is not mistaken for a run', () => {
    const lines: string[] = []
    printReconcileReport(
      { committed: 2, grantsSettled: 0, seatsFrozen: 3, domainsRevoked: ['a.test'], domainsExempted: 1, resolverRegistered: true, dryRun: true },
      (m) => lines.push(m),
    )
    expect(lines.some((l) => l.includes('would commit 2'))).toBe(true)
    expect(lines.some((l) => l.includes('would freeze 3'))).toBe(true)
    expect(lines.some((l) => l.includes('would revoke 1'))).toBe(true)
    // The cert-manager cleanup reminder applies only to a real revocation.
    expect(lines.some((l) => l.includes('cert-manager'))).toBe(false)
  })
})
