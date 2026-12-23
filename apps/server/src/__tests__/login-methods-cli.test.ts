// The login-methods break-glass CLI: prints each method's blocker, enables or disables methods with
// an operator ledger entry, never creates config, and cannot override the LOGIN_METHODS ceiling.
import { describe, it, expect, afterAll, afterEach } from 'vitest'
import postgres from 'postgres'
import { inspectLoginMethods, recoverLoginMethods, renderPicture } from '../scripts/login-methods.js'
import { registerSamlEntitlement, resetSamlEntitlement } from '../auth/saml-entitlement.js'
import { resolveEntitlements } from '@wikistead/entitlements'

// No SAML entitlement predicate is registered by default, so register one per file to let the blocker chain reach
// 'config'.
registerSamlEntitlement((t) => resolveEntitlements(t.plan).samlSso)

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const created: string[] = []

async function freshTenant(slug: string): Promise<string> {
  const [t] = await admin<{ id: string }[]>`INSERT INTO tenants (slug, plan) VALUES (${slug}, 'free') RETURNING id`
  created.push(t.id)
  return t.id
}
const seedOidc = (tenantId: string, enabled: boolean) =>
  admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, redirect_uri, enabled)
    VALUES (${crypto.randomUUID()}, ${tenantId}, 'https://idp.test/', 'c', 'https://app.test/cb', ${enabled})`
const ledgerCount = async (tenantId: string) =>
  Number((await admin<{ n: string }[]>`SELECT count(*) AS n FROM operator_audit_log WHERE target = ${'tenant:' + tenantId}`)[0]!.n)

afterEach(() => {
  delete process.env.LOGIN_METHODS
  delete process.env.PLATFORM_OIDC_ISSUER
})
afterAll(async () => {
  resetSamlEntitlement()
  for (const id of created) {
    await admin`DELETE FROM tenant_login_prefs WHERE tenant_id = ${id}`.catch(() => {})
    await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${id}`.catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${id}`.catch(() => {})
  }
  await admin.end()
}, 30_000)

describe('tenant:login-methods (break-glass)', () => {
  it('prints the picture with a per-method blocker', async () => {
    const slug = `bglogin-pic-${Date.now().toString(36)}`
    const id = await freshTenant(slug)
    await seedOidc(id, false)
    const p = await inspectLoginMethods(admin, { slug })
    expect(p.methods['tenant-oidc']).toMatchObject({ configured: true, selected: false, effective: false, blocker: 'selection' })
    expect(p.methods['platform-oidc'].blocker, 'no platform env in this suite').toBe('config')
    expect(p.methods.saml.blocker).toBe('config')
    expect(p.effectiveSet).toEqual([])
    expect(renderPicture(p)).toContain('EMPTY')
  })

  it('--enable=tenant-oidc re-enables a disabled IdP and records it in the operator ledger', async () => {
    const slug = `bglogin-en-${Date.now().toString(36)}`
    const id = await freshTenant(slug)
    await seedOidc(id, false) // config exists but is off, so no admin can log in
    const before = await ledgerCount(id)
    const r = await recoverLoginMethods(admin, { slug, operator: 'op-3am', enable: 'tenant-oidc' })
    expect(r.changed).toBe(true)
    expect(r.picture.methods['tenant-oidc'].effective).toBe(true)
    expect(r.picture.effectiveSet).toContain('tenant-oidc')
    expect(await ledgerCount(id), 'the write is recorded').toBe(before + 1)
    // A second run changes nothing and appends nothing.
    const again = await recoverLoginMethods(admin, { slug, operator: 'op-3am', enable: 'tenant-oidc' })
    expect(again.changed).toBe(false)
    expect(await ledgerCount(id)).toBe(before + 1)
  })

  it('--enable on a tenant without config errors and writes nothing', async () => {
    const slug = `bglogin-nc-${Date.now().toString(36)}`
    const id = await freshTenant(slug)
    await expect(recoverLoginMethods(admin, { slug, operator: 'op', enable: 'saml' }))
      .rejects.toMatchObject({ code: 'no_config' })
    expect(await ledgerCount(id)).toBe(0)
  })

  it('may disable the last method, and reports the set as empty', async () => {
    const slug = `bglogin-ov-${Date.now().toString(36)}`
    const id = await freshTenant(slug)
    await seedOidc(id, true) // only effective method
    const r = await recoverLoginMethods(admin, { slug, operator: 'op', disable: 'tenant-oidc' })
    expect(r.changed, 'no 409 for the operator').toBe(true)
    expect(r.picture.effectiveSet).toEqual([])
    expect(renderPicture(r.picture)).toContain('EMPTY')
  })

  it('a ceiling-blocked method stays off and the output names LOGIN_METHODS', async () => {
    const slug = `bglogin-ceiling-${Date.now().toString(36)}`
    const id = await freshTenant(slug)
    await seedOidc(id, false)
    process.env.LOGIN_METHODS = 'platform-oidc,saml' // ceiling drops tenant-oidc
    const r = await recoverLoginMethods(admin, { slug, operator: 'op', enable: 'tenant-oidc' })
    expect(r.picture.methods['tenant-oidc']).toMatchObject({ selected: true, effective: false, blocker: 'ceiling' })
    expect(renderPicture(r.picture)).toContain('LOGIN_METHODS')
  })

  it('--platform-login on/off drives the prefs row and the output says whether it applies', async () => {
    const slug = `bglogin-pl-${Date.now().toString(36)}`
    const id = await freshTenant(slug)
    process.env.PLATFORM_OIDC_ISSUER = 'https://platform.example'
    await seedOidc(id, true) // with an own IdP the pref applies
    const off = await recoverLoginMethods(admin, { slug, operator: 'op', platformLogin: 'off' })
    expect(off.picture.methods['platform-oidc']).toMatchObject({ selected: false, effective: false })
    // Without an own IdP the stored pref is off but has no effect.
    await admin`UPDATE tenant_oidc SET enabled = false WHERE tenant_id = ${id}`
    const lapsed = await inspectLoginMethods(admin, { slug })
    expect(lapsed.methods['platform-oidc']).toMatchObject({ selected: false, effective: true })
    expect(renderPicture(lapsed)).toContain('that preference has lapsed')
    const on = await recoverLoginMethods(admin, { slug, operator: 'op', platformLogin: 'on' })
    expect(on.picture.methods['platform-oidc']).toMatchObject({ selected: true, effective: true })
    expect(await ledgerCount(id)).toBe(2)
  })
})
