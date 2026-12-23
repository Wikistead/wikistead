// The operator command that creates a tenant's first administrator: the invited person must be able
// to sign in and administer it. Throwaway tenants, so `members` starts empty.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/index.js'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { createLocalAdmin, renderLocalAdmin } from '../scripts/local-admin.js'
import { acceptLocalInvite } from '../auth/invites.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const asTenant = (id: string, plan = 'business'): Tenant => ({ id, slug: id, plan, isolation: 'logical' }) as Tenant

const madeSlugs: string[] = []
const cleanup: { user: string; relation: string; object: string }[] = []

/** Drop everything a throwaway tenant leaves behind, in FK order. */
async function dropTenant(slug: string): Promise<void> {
  const [t] = await admin<{ id: string }[]>`SELECT id FROM tenants WHERE slug = ${slug}`
  if (!t) return
  await admin`DELETE FROM local_credentials WHERE member_sub IN (SELECT sub FROM members WHERE tenant_id = ${t.id})`.catch(() => {})
  await admin`DELETE FROM invites WHERE tenant_id = ${t.id}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${t.id}`.catch(() => {})
  await admin`DELETE FROM tenant_login_prefs WHERE tenant_id = ${t.id}`.catch(() => {})
  await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${t.id}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${t.id}`.catch(() => {})
}

beforeAll(async () => { /* nothing shared: each case owns its tenant */ }, 60_000)

afterAll(async () => {
  await deleteTuples(fgaClient, cleanup).catch(() => {})
  for (const s of madeSlugs) await dropTenant(s)
  await admin.end(); await pool.end()
}, 180_000)

const memberCount = async (tenantId: string): Promise<number> =>
  Number((await admin<{ n: string }[]>`SELECT count(*) AS n FROM members WHERE tenant_id = ${tenantId}`)[0]!.n)

const ledgerActions = async (tenantId: string): Promise<string[]> =>
  (await admin<{ action: string }[]>`SELECT action FROM operator_audit_log WHERE target = ${`tenant:${tenantId}`} ORDER BY seq`)
    .map((r) => r.action)

describe('the operator-created first admin can sign in', () => {
  it('--create creates the tenant and enables passwords, and the invite seats a working admin', async () => {
    const slug = `laclia${STAMP}`
    madeSlugs.push(slug)
    const res = await createLocalAdmin(admin, { slug, email: `first-${STAMP}@e2e.test`, create: true, plan: 'business', by: 'probe', origin: 'https://x.e2e.test' })

    expect(res.created, 'the tenant was made by this act').toBe(true)
    expect(await memberCount(res.tenantId), 'no member yet').toBe(0)
    expect(res.enabledLocalLogin, 'password sign-in had to be switched on').toBe(true)
    const [prefs] = await admin<{ local_login_enabled: boolean }[]>`
      SELECT local_login_enabled FROM tenant_login_prefs WHERE tenant_id = ${res.tenantId}`
    expect(prefs?.local_login_enabled, 'the row is updated too').toBe(true)

    // The invited person signs in and is an administrator.
    const token = new URL(res.inviteUrl).searchParams.get('token')!
    const db = await acquireTenantDb(asTenant(res.tenantId))
    try {
      const accepted = await acceptLocalInvite({ db, fga: fgaClient }, { id: res.tenantId, plan: 'business', seatQuantity: null }, token, 'lacli-passphrase-1')
      expect(accepted.ok, 'the invite link works').toBe(true)
      if (!accepted.ok) return
      cleanup.push({ user: `user:${accepted.sub}`, relation: 'admin', object: `tenant:${res.tenantId}` })

      const [row] = await admin<{ role: string }[]>`SELECT role FROM members WHERE tenant_id = ${res.tenantId}`
      expect(row?.role, 'seated as an admin').toBe('admin')
      // A members row without the FGA tuple is an admin who cannot do anything.
      const { tuples } = await fgaClient.read({ user: `user:${accepted.sub}`, object: `tenant:${res.tenantId}` })
      expect((tuples ?? []).map((t) => t.key?.relation), 'the tenant admin tuple exists').toContain('admin')
    } finally {
      await db.release()
    }

    expect(await ledgerActions(res.tenantId), 'recorded in the operator ledger').toEqual(['tenant.local_admin_created'])
    expect(renderLocalAdmin(res).join('\n'), 'no SSO warning').not.toMatch(/WARNING/)
  }, 240_000)

  it('without --create it refuses an unknown slug rather than inventing a tenant', async () => {
    await expect(
      createLocalAdmin(admin, { slug: `laclimissing${STAMP}`, email: `x-${STAMP}@e2e.test`, by: 'probe' }),
      'a typo in a slug must not silently make a second tenant',
    ).rejects.toThrow(/--create/)
  }, 60_000)

  it('recovering a member-less SSO-required tenant warns and keeps the policy', async () => {
    // The one case where the command overrides policy: password recovery with a working IdP and no
    // members.
    const slug = `laclib${STAMP}`
    madeSlugs.push(slug)
    const [t] = await admin<{ id: string }[]>`
      INSERT INTO tenants (slug, plan) VALUES (${slug}, 'business') RETURNING id`
    const tenantId = t!.id
    await admin`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled, sso_required) VALUES (${tenantId}, false, true)`
    // A working federated connection, or the SSO requirement would not apply.
    await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, redirect_uri, enabled)
                VALUES (gen_random_uuid(), ${tenantId}, 'https://idp.e2e.test', 'lacli', 'https://x.e2e.test/cb', true)`
    expect(await memberCount(tenantId), 'premise: a stranded tenant, nobody seated').toBe(0)

    const res = await createLocalAdmin(admin, { slug, email: `rescue-${STAMP}@e2e.test`, by: 'probe', origin: 'https://x.e2e.test' })
    expect(res.created, 'an existing tenant is recovered, not remade').toBe(false)
    expect(res.steppedOverStance, 'the SSO requirement was overridden').toBe(true)

    // The policy itself is not rewritten.
    const [after] = await admin<{ sso_required: boolean }[]>`
      SELECT sso_required FROM tenant_login_prefs WHERE tenant_id = ${tenantId}`
    expect(after?.sso_required, 'sso_required is unchanged').toBe(true)

    // Both facts are recorded as separate ledger entries.
    expect(await ledgerActions(tenantId)).toEqual(['tenant.local_admin_recovered', 'tenant.sso_stance_overridden'])

    // The output announces the override.
    const printed = renderLocalAdmin(res).join('\n')
    expect(printed, 'the override is announced').toMatch(/WARNING: this tenant requires SSO/)
    expect(printed, 'and the output is clear that the policy still stands').toMatch(/stance itself was not changed/)
    expect(printed, 'the link is printed').toContain(res.inviteUrl)

    // The rescued admin can sign in.
    const token = new URL(res.inviteUrl).searchParams.get('token')!
    const db = await acquireTenantDb(asTenant(tenantId))
    try {
      const accepted = await acceptLocalInvite({ db, fga: fgaClient }, { id: tenantId, plan: 'business', seatQuantity: null }, token, 'lacli-passphrase-2')
      expect(accepted.ok, 'the rescue link is accepted').toBe(true)
      if (accepted.ok) cleanup.push({ user: `user:${accepted.sub}`, relation: 'admin', object: `tenant:${tenantId}` })
    } finally {
      await db.release()
    }
  }, 240_000)

  it('a tenant already offering passwords is not reported as changed', async () => {
    // The operator reads this line to decide what to undo.

    const slug = `laclic${STAMP}`
    madeSlugs.push(slug)
    const [t] = await admin<{ id: string }[]>`INSERT INTO tenants (slug, plan) VALUES (${slug}, 'business') RETURNING id`
    await admin`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${t!.id}, true)`
    const res = await createLocalAdmin(admin, { slug, email: `already-${STAMP}@e2e.test`, by: 'probe', origin: 'https://x.e2e.test' })
    expect(res.enabledLocalLogin, 'it was already on').toBe(false)
    expect(renderLocalAdmin(res).join('\n')).toContain('password sign-in: already on')
  }, 120_000)
})
