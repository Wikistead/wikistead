// Uses a private tenant because the plan reconciler runs across all tenants.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { reconcilePlans } from '../scripts/plan-reconcile.js'
import { UNLIMITED, registerEntitlementsResolver, resetEntitlementsResolver } from '@wikistead/entitlements'
import { privateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
let t: Awaited<ReturnType<typeof privateTenant>>

const seedDomain = (domain: string, status: 'verified' | 'pending' = 'verified') =>
  admin`INSERT INTO custom_domains (tenant_id, domain, status, verification_token, verified_at)
        VALUES (${t.id}, ${domain}, ${status}, 'tok', ${status === 'verified' ? admin`now()` : null})`
const domainRows = async () =>
  (await admin<{ domain: string }[]>`SELECT domain FROM custom_domains WHERE tenant_id = ${t.id}`).map((r) => r.domain)
const mapping = async () =>
  (await admin<{ custom_domain: string | null }[]>`SELECT custom_domain FROM tenants WHERE id = ${t.id}`)[0]!.custom_domain

const downgradeTo = (plan: string) =>
  admin`UPDATE tenants SET plan = 'team', pending_plan = ${plan}, pending_plan_at = now() WHERE id = ${t.id}`

beforeAll(async () => { t = await privateTenant(admin, 'cdrevoke') }, 60_000)
afterEach(async () => {
  resetEntitlementsResolver()
  await admin`DELETE FROM custom_domains WHERE tenant_id = ${t.id}`.catch(() => {})
  await admin`UPDATE tenants SET plan = 'team', pending_plan = NULL, pending_plan_at = NULL, custom_domain = NULL, deleted_at = NULL, deletion_requested_by = NULL WHERE id = ${t.id}`.catch(() => {})
})
afterAll(async () => { await t.dispose(); await admin.end(); await pool.end() }, 60_000)

// A downgrade can fall due while the workspace is in its removal grace. It must wait, since a
// restore cannot give a revoked domain back.
describe('downgrade during the removal grace', () => {
  it('waits until the workspace is restored before revoking', async () => {
    registerEntitlementsResolver(() => ({ ...UNLIMITED, customDomain: false }))
    await seedDomain('kept.cdrevoke.test')
    await admin`UPDATE tenants SET custom_domain = 'kept.cdrevoke.test' WHERE id = ${t.id}`
    await downgradeTo('free')
    await admin`UPDATE tenants SET deleted_at = now() - interval '10 days', deletion_requested_by = 'dev-user' WHERE id = ${t.id}`

    const during = await reconcilePlans(admin, { graceSeconds: 0 })
    expect(during.domainsRevoked, 'nothing revoked during the grace').not.toContain('kept.cdrevoke.test')
    expect(await domainRows()).toEqual(['kept.cdrevoke.test'])
    expect(await mapping()).toBe('kept.cdrevoke.test')
    const [held] = await admin<{ plan: string; pending_plan: string | null }[]>`SELECT plan, pending_plan FROM tenants WHERE id = ${t.id}`
    expect(held, 'the downgrade waits, still pending').toEqual({ plan: 'team', pending_plan: 'free' })

    // restore the workspace
    await admin`UPDATE tenants SET deleted_at = NULL, deletion_requested_by = NULL WHERE id = ${t.id}`
    const after = await reconcilePlans(admin, { graceSeconds: 0 })
    expect(after.domainsRevoked).toContain('kept.cdrevoke.test')
    expect(await domainRows()).toEqual([])
    const [committed] = await admin<{ plan: string; pending_plan: string | null }[]>`SELECT plan, pending_plan FROM tenants WHERE id = ${t.id}`
    expect(committed).toEqual({ plan: 'free', pending_plan: null })
  }, 60_000)
})

describe('custom domains are revoked when the plan loses them', () => {
  it('revokes every domain, re-derives the mapping and reports them', async () => {
    registerEntitlementsResolver(() => ({ ...UNLIMITED, customDomain: false }))
    await seedDomain('docs.cdrevoke.test')
    await seedDomain('help.cdrevoke.test')
    await admin`UPDATE tenants SET custom_domain = 'help.cdrevoke.test' WHERE id = ${t.id}`
    await downgradeTo('free')

    const { domainsRevoked } = await reconcilePlans(admin, { graceSeconds: 0 })

    expect(await domainRows(), 'rows deleted').toEqual([])
    expect(await mapping(), 'mapping re-derived from the rows').toBeNull()
    expect(domainsRevoked.sort(), 'reported for certificate cleanup').toEqual(
      ['docs.cdrevoke.test', 'help.cdrevoke.test'],
    )
  }, 60_000)

  it('keeps domains when the new plan still includes customDomain', async () => {
    registerEntitlementsResolver(() => ({ ...UNLIMITED, customDomain: true }))
    await seedDomain('stay.cdrevoke.test')
    await downgradeTo('pro')

    const { committed, domainsRevoked } = await reconcilePlans(admin, { graceSeconds: 0 })

    expect(committed).toBe(1)
    expect(domainsRevoked).toEqual([])
    expect(await domainRows()).toEqual(['stay.cdrevoke.test'])
  }, 60_000)

  it('does not restore a revoked domain on re-upgrade', async () => {
    registerEntitlementsResolver(() => ({ ...UNLIMITED, customDomain: false }))
    await seedDomain('gone.cdrevoke.test')
    await downgradeTo('free')
    await reconcilePlans(admin, { graceSeconds: 0 })

    // DNS may have moved on, so the tenant must add and verify the domain again.
    registerEntitlementsResolver(() => ({ ...UNLIMITED, customDomain: true }))
    await admin`UPDATE tenants SET plan = 'free', pending_plan = 'team', pending_plan_at = now() WHERE id = ${t.id}`
    await reconcilePlans(admin, { graceSeconds: 0 })

    expect(await domainRows()).toEqual([])
  }, 60_000)

  it('revokes nothing on a second run', async () => {
    registerEntitlementsResolver(() => ({ ...UNLIMITED, customDomain: false }))
    await seedDomain('twice.cdrevoke.test')
    await downgradeTo('free')

    const first = await reconcilePlans(admin, { graceSeconds: 0 })
    const second = await reconcilePlans(admin, { graceSeconds: 0 })

    expect(first.domainsRevoked).toEqual(['twice.cdrevoke.test'])
    expect(second.committed, 'nothing pending').toBe(0)
    expect(second.domainsRevoked).toEqual([])
  }, 60_000)

  it('revokes nothing on a self-hosted build', async () => {
    // no entitlements resolver registered, so everything is unlimited
    await seedDomain('selfhost.cdrevoke.test')
    await downgradeTo('free')

    const { domainsRevoked } = await reconcilePlans(admin, { graceSeconds: 0 })

    expect(domainsRevoked).toEqual([])
    expect(await domainRows()).toEqual(['selfhost.cdrevoke.test'])
  }, 60_000)

  // A domain an operator registered (`local-admin --domain`) belongs to the deployment, whatever the plan.
  it('keeps an operator-registered domain but revokes a DNS-verified one', async () => {
    registerEntitlementsResolver(() => ({ ...UNLIMITED, customDomain: false }))
    await seedDomain('proved.cdrevoke.test')
    await admin`INSERT INTO custom_domains (tenant_id, domain, status, verification_token, verified_at, source)
                VALUES (${t.id}, 'operator.cdrevoke.test', 'verified', 'tok', now(), 'shell')`
    await downgradeTo('free')

    const { domainsRevoked } = await reconcilePlans(admin, { graceSeconds: 0 })

    expect(domainsRevoked, 'only the DNS-verified row is revoked').toEqual(['proved.cdrevoke.test'])
    expect(await domainRows(), 'the operator row is kept').toEqual(['operator.cdrevoke.test'])
    // the remaining verified row becomes the mapping
    expect(await mapping()).toBe('operator.cdrevoke.test')
  }, 60_000)
})
