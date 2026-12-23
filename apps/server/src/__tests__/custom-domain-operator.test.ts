// Uses throwaway tenants: leftovers in the shared fixtures would upset the cross-workspace checks.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { namespaceSchema, provisionNamespaceSchema, promoteTenantToNamespace } from '../db/namespace.js'
import { addCustomDomain, verifyCustomDomain, registerCustomDomainByOperator, recheckCustomDomains } from '../routes/custom-domains.js'
import { createLocalAdmin } from '../scripts/local-admin.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const asTenant = (id: string, plan = 'business'): Tenant => ({ id, slug: id, plan, isolation: 'logical' }) as Tenant

const madeSlugs: string[] = []
let app: FastifyInstance

/** Drops a throwaway tenant's rows in FK order. */
async function dropTenant(slug: string): Promise<void> {
  const [t] = await admin<{ id: string }[]>`SELECT id FROM tenants WHERE slug = ${slug}`
  if (!t) return
  await admin`DELETE FROM custom_domains WHERE tenant_id = ${t.id}`.catch(() => {})
  await admin.unsafe(`DROP SCHEMA IF EXISTS ${namespaceSchema(t.id)} CASCADE`).catch(() => {})
  await admin`DELETE FROM local_credentials WHERE member_sub IN (SELECT sub FROM members WHERE tenant_id = ${t.id})`.catch(() => {})
  await admin`DELETE FROM invites WHERE tenant_id = ${t.id}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${t.id}`.catch(() => {})
  await admin`DELETE FROM tenant_login_prefs WHERE tenant_id = ${t.id}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${t.id}`.catch(() => {})
}

const mkTenant = async (slug: string, plan = 'business'): Promise<string> => {
  madeSlugs.push(slug)
  const [t] = await admin<{ id: string }[]>`INSERT INTO tenants (slug, plan) VALUES (${slug}, ${plan}) RETURNING id`
  return t!.id
}

const ledgerActions = async (tenantId: string): Promise<string[]> =>
  (await admin<{ action: string }[]>`SELECT action FROM operator_audit_log WHERE target = ${`tenant:${tenantId}`} ORDER BY seq`)
    .map((r) => r.action)

beforeAll(async () => { app = await buildApp(); await app.ready() }, 60_000)
afterAll(async () => {
  for (const s of madeSlugs) await dropTenant(s)
  await app.close(); await admin.end(); await pool.end()
}, 180_000)

describe('local-admin --domain', () => {
  it('a reserved-label host returns 404 before registration and resolves after', async () => {
    const slug = `cdopa${STAMP}`
    const tenantId = await mkTenant(slug)
    const host = `docs-${STAMP}.example.com`

    const before = await app.inject({ method: 'GET', url: '/me/settings', headers: { host } })
    expect(before.statusCode, 'no mapping yet, so the workspace is unknown').toBe(404)

    await registerCustomDomainByOperator(tenantId, host)

    const after = await app.inject({ method: 'GET', url: '/me/settings', headers: { host } })
    // The tenant resolves, so any refusal now is about the session.
    expect(after.statusCode, 'the tenant resolved').not.toBe(404)
  }, 60_000)

  it('is idempotent and does not reset a row changed since the first run', async () => {
    const slug = `cdopb${STAMP}`
    const tenantId = await mkTenant(slug)
    const host = `idem-${STAMP}.example.com`

    await registerCustomDomainByOperator(tenantId, host)
    // Simulate the sweep or a manual verify updating the row.
    await admin`UPDATE custom_domains SET check_failures = 7, last_ok_at = now() - interval '3 hours'
                WHERE tenant_id = ${tenantId} AND domain = ${host}`

    await registerCustomDomainByOperator(tenantId, host) // second run

    const rows = await admin<{ check_failures: number }[]>`
      SELECT check_failures FROM custom_domains WHERE tenant_id = ${tenantId} AND domain = ${host}`
    expect(rows, 'exactly one row').toHaveLength(1)
    expect(rows[0]!.check_failures, 'the second run kept the updated row').toBe(7)
    const [t] = await admin<{ custom_domain: string | null }[]>`SELECT custom_domain FROM tenants WHERE id = ${tenantId}`
    expect(t!.custom_domain).toBe(host)
  }, 60_000)

  it('refuses a host labelled with another workspace\'s slug, which keeps resolving', async () => {
    const holderSlug = `cdopacme${STAMP}`
    await mkTenant(holderSlug)
    const targetId = await mkTenant(`cdophandbook${STAMP}`)
    const host = `${holderSlug}.example.com`

    await expect(registerCustomDomainByOperator(targetId, host))
      .rejects.toMatchObject({ statusCode: 409, code: 'slug_conflict' })

    // The holder still resolves through its own slug.
    const r = await app.inject({ method: 'GET', url: '/me/settings', headers: { host: `${holderSlug}.localhost` } })
    expect(r.statusCode).not.toBe(404)
  }, 60_000)

  it('refuses a host another workspace holds, even in a promoted schema', async () => {
    // Neither unique constraint may catch this, so only the cross-tenant lookup can refuse it: the
    // holder is promoted (no public row) and a newer second domain fills `tenants.custom_domain`.
    const holderSlug = `cdophandbook2_${STAMP}`
    const holderId = await mkTenant(holderSlug)
    const targetId = await mkTenant(`cdoptarget${STAMP}`)
    const host = `docs2-${STAMP}.example.com` // a reserved-style label that matches no workspace slug
    const holderSecondHost = `handbook2-other-${STAMP}.example.com`

    // `UNIQUE (domain)` does not cover rows in ns_<holder>.
    await provisionNamespaceSchema(holderId, admin)
    await promoteTenantToNamespace({ id: holderId, slug: holderSlug, plan: 'business', isolation: 'logical' } as Tenant, admin)
    await admin`UPDATE tenants SET isolation = 'namespace' WHERE id = ${holderId}`
    await registerCustomDomainByOperator(holderId, host)
    await registerCustomDomainByOperator(holderId, holderSecondHost)
    // Make the second domain strictly newer, since two `now()` calls could tie.
    await admin`UPDATE custom_domains SET verified_at = now() + interval '1 second'
                WHERE tenant_id = ${holderId} AND domain = ${holderSecondHost}`
    await admin`UPDATE tenants SET custom_domain = ${holderSecondHost} WHERE id = ${holderId}`

    // Check the fixture's preconditions.
    const noPublicRow = await admin`SELECT 1 FROM custom_domains WHERE domain = ${host}`
    expect(noPublicRow, 'no public.custom_domains row for host').toHaveLength(0)
    const [holderMirror] = await admin<{ custom_domain: string | null }[]>`SELECT custom_domain FROM tenants WHERE id = ${holderId}`
    expect(holderMirror!.custom_domain, 'the mirror points at the second domain').toBe(holderSecondHost)

    const rejection = await registerCustomDomainByOperator(targetId, host).catch((e: unknown) => e)
    expect(rejection, 'refused by the app, not by a constraint violation').toMatchObject({ statusCode: 409, code: 'domain_taken' })
    expect((rejection as { code?: string }).code, 'never the raw Postgres unique_violation').not.toBe('23505')

    const inSchema = await admin.unsafe(
      `SELECT 1 FROM ${namespaceSchema(holderId)}.custom_domains WHERE domain = $1`, [host],
    ) as unknown as unknown[]
    expect(inSchema, 'the promoted holder\'s row is in its own schema').toHaveLength(1)
    const inPublic = await admin`SELECT 1 FROM custom_domains WHERE domain = ${host} AND tenant_id != ${holderId}`
    expect(inPublic, 'and no public row exists for another tenant').toHaveLength(0)
  }, 60_000)

  it('writes the row to a promoted tenant\'s own schema, not public', async () => {
    const slug = `cdopns${STAMP}`
    const tenantId = await mkTenant(slug)
    await provisionNamespaceSchema(tenantId, admin)
    await promoteTenantToNamespace({ id: tenantId, slug, plan: 'business', isolation: 'logical' } as Tenant, admin)
    await admin`UPDATE tenants SET isolation = 'namespace' WHERE id = ${tenantId}`
    const host = `ns-${STAMP}.example.com`

    await registerCustomDomainByOperator(tenantId, host)

    const inSchema = await admin.unsafe(
      `SELECT 1 FROM ${namespaceSchema(tenantId)}.custom_domains WHERE domain = $1`, [host],
    ) as unknown as unknown[]
    expect(inSchema).toHaveLength(1)
    const inPublic = await admin`SELECT 1 FROM custom_domains WHERE domain = ${host}`
    expect(inPublic, 'absent from public.custom_domains').toHaveLength(0)
  }, 60_000)

  it('the sweep skips shell-registered domains and demotes route-registered ones', async () => {
    const slug = `cdopsweep${STAMP}`
    const tenantId = await mkTenant(slug, 'pro')
    const shellHost = `shell-${STAMP}.example.com`
    const routeHost = `route-${STAMP}.example.com`

    await registerCustomDomainByOperator(tenantId, shellHost)

    const { acquireTenantDb } = await import('../db/index.js')
    const tdb = await acquireTenantDb(asTenant(tenantId, 'pro'))
    try {
      await addCustomDomain(tdb, { tenantId, plan: 'pro', domain: routeHost })
      const [tok] = await admin<{ verification_token: string }[]>`
        SELECT verification_token FROM custom_domains WHERE domain = ${routeHost}`
      await verifyCustomDomain(tdb, { tenantId, domain: routeHost }, { resolveTxt: async () => [[tok!.verification_token]] })
    } finally {
      await tdb.release()
    }

    // Both rows are verified. Past the grace window, only the route-registered one is demoted.
    await admin`UPDATE custom_domains SET last_ok_at = now() - interval '48 hours', check_failures = 2
                WHERE domain IN (${shellHost}, ${routeHost})`

    const res = await recheckCustomDomains({ resolveTxt: async () => [], now: new Date() })
    expect(res.demoted, 'the route-registered domain is demoted').toContain(routeHost)
    expect(res.demoted, 'the shell-registered domain is never checked').not.toContain(shellHost)

    const [shellRow] = await admin<{ status: string }[]>`SELECT status FROM custom_domains WHERE domain = ${shellHost}`
    expect(shellRow!.status).toBe('verified')
  }, 60_000)

  it('a later web-verified domain replaces the shell one in tenants.custom_domain', async () => {
    const slug = `cdoporder${STAMP}`
    const tenantId = await mkTenant(slug, 'pro')
    const shellHost = `first-${STAMP}.example.com`
    const webHost = `second-${STAMP}.example.com`

    await registerCustomDomainByOperator(tenantId, shellHost)
    let [t] = await admin<{ custom_domain: string | null }[]>`SELECT custom_domain FROM tenants WHERE id = ${tenantId}`
    expect(t!.custom_domain, 'the shell registration sets the mirror').toBe(shellHost)

    const { acquireTenantDb } = await import('../db/index.js')
    const tdb = await acquireTenantDb(asTenant(tenantId, 'pro'))
    try {
      await addCustomDomain(tdb, { tenantId, plan: 'pro', domain: webHost })
      const [tok] = await admin<{ verification_token: string }[]>`
        SELECT verification_token FROM custom_domains WHERE domain = ${webHost}`
      await verifyCustomDomain(tdb, { tenantId, domain: webHost }, { resolveTxt: async () => [[tok!.verification_token]] })
    } finally {
      await tdb.release()
    }

    ;[t] = await admin<{ custom_domain: string | null }[]>`SELECT custom_domain FROM tenants WHERE id = ${tenantId}`
    expect(t!.custom_domain, 'the later web-verified domain takes the mirror').toBe(webHost)
  }, 60_000)

  it('rolls back the custom_domains row when the tenants update fails', async () => {
    // A CHECK constraint on `tenants.custom_domain` fails the UPDATE inside the same transaction,
    // after the `custom_domains` INSERT, without tripping the cross-tenant lookup first.
    const slug = `cdopatomic${STAMP}`
    const tenantId = await mkTenant(slug)
    const host = `atomic-${STAMP}.example.com`
    const guard = `cdop_atomicity_guard_${STAMP}`

    await admin.unsafe(`ALTER TABLE tenants ADD CONSTRAINT ${guard} CHECK (custom_domain IS DISTINCT FROM '${host}')`)
    try {
      await expect(registerCustomDomainByOperator(tenantId, host)).rejects.toThrow()
    } finally {
      await admin.unsafe(`ALTER TABLE tenants DROP CONSTRAINT ${guard}`)
    }

    const rows = await admin`SELECT 1 FROM custom_domains WHERE tenant_id = ${tenantId} AND domain = ${host}`
    expect(rows, 'the row was rolled back').toHaveLength(0)
    const [t] = await admin<{ custom_domain: string | null }[]>`SELECT custom_domain FROM tenants WHERE id = ${tenantId}`
    expect(t!.custom_domain, 'and the mirror itself was never set').toBeNull()
  }, 60_000)

  it('registers the domain, prints DNS instructions, and writes the audit entries', async () => {
    const slug = `cdopcli${STAMP}`
    madeSlugs.push(slug)
    const host = `cli-${STAMP}.example.com`
    const { renderLocalAdmin } = await import('../scripts/local-admin.js')

    const res = await createLocalAdmin(admin, {
      slug, email: `first-${STAMP}@e2e.test`, create: true, plan: 'business', by: 'probe',
      origin: 'https://x.e2e.test', domain: host,
    })
    expect(res.registeredDomain).toBe(host)
    expect(await ledgerActions(res.tenantId)).toEqual([
      'tenant.local_admin_created', 'tenant.custom_domain_registered_by_operator',
    ])
    const printed = renderLocalAdmin(res).join('\n')
    expect(printed, 'DNS instructions are printed').toMatch(/point .* at this server/)
    expect(printed).toContain(host)
  }, 120_000)
})
