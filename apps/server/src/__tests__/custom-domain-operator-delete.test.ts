// A reserved-label host has no web route to re-prove ownership, so only an operator could restore it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { namespaceSchema, provisionNamespaceSchema, promoteTenantToNamespace } from '../db/namespace.js'
import {
  addCustomDomain, verifyCustomDomain, registerCustomDomainByOperator, removeCustomDomain, listCustomDomains,
} from '../routes/custom-domains.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const asTenant = (id: string, plan = 'pro'): Tenant => ({ id, slug: id, plan, isolation: 'logical' }) as Tenant

const madeSlugs: string[] = []

async function dropTenant(slug: string): Promise<void> {
  const [t] = await admin<{ id: string }[]>`SELECT id FROM tenants WHERE slug = ${slug}`
  if (!t) return
  await admin`DELETE FROM custom_domains WHERE tenant_id = ${t.id}`.catch(() => {})
  await admin.unsafe(`DROP SCHEMA IF EXISTS ${namespaceSchema(t.id)} CASCADE`).catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${t.id}`.catch(() => {})
}

const mkTenant = async (slug: string): Promise<string> => {
  madeSlugs.push(slug)
  const [t] = await admin<{ id: string }[]>`INSERT INTO tenants (slug, plan) VALUES (${slug}, 'pro') RETURNING id`
  return t!.id
}

/** Adds and verifies a domain through the web route, giving a `source='dns'` row. */
async function proveThroughTheWebRoute(tenantId: string, domain: string): Promise<void> {
  const { acquireTenantDb } = await import('../db/index.js')
  const tdb = await acquireTenantDb(asTenant(tenantId))
  try {
    await addCustomDomain(tdb, { tenantId, plan: 'pro', domain })
    const [tok] = await admin<{ verification_token: string }[]>`
      SELECT verification_token FROM custom_domains WHERE domain = ${domain}`
    await verifyCustomDomain(tdb, { tenantId, domain }, { resolveTxt: async () => [[tok!.verification_token]] })
  } finally {
    await tdb.release()
  }
}

const withDb = async <T>(tenantId: string, fn: (db: Awaited<ReturnType<typeof import('../db/index.js')['acquireTenantDb']>>) => Promise<T>): Promise<T> => {
  const { acquireTenantDb } = await import('../db/index.js')
  const tdb = await acquireTenantDb(asTenant(tenantId))
  try { return await fn(tdb) } finally { await tdb.release() }
}

const rowsFor = async (tenantId: string): Promise<{ domain: string; source: string }[]> =>
  admin<{ domain: string; source: string }[]>`
    SELECT domain, source FROM custom_domains WHERE tenant_id = ${tenantId} ORDER BY domain`

afterAll(async () => {
  for (const s of madeSlugs) await dropTenant(s)
  await admin.end(); await pool.end()
}, 180_000)

describe('the tenant cannot release what an operator registered', () => {
  // Both cases share one tenant: one row is refused and the other is removed.
  it('refuses to remove the shell row but removes the web-verified one', async () => {
    const slug = `cdopdela${STAMP}`
    const tenantId = await mkTenant(slug)
    const shellHost = `shell-${STAMP}.example.com`
    const webHost = `web-${STAMP}.example.com`

    await registerCustomDomainByOperator(tenantId, shellHost)
    await proveThroughTheWebRoute(tenantId, webHost)
    expect(await rowsFor(tenantId), 'fixture: one row of each provenance').toEqual([
      { domain: shellHost, source: 'shell' },
      { domain: webHost, source: 'dns' },
    ])

    await withDb(tenantId, async (db) => {
      // The code distinguishes this from a missing domain (404) or an entitlement refusal (403).
      await expect(removeCustomDomain(db, { tenantId, domain: shellHost }))
        .rejects.toMatchObject({ statusCode: 409, code: 'operator_managed' })
      await expect(removeCustomDomain(db, { tenantId, domain: webHost })).resolves.toBeUndefined()
    })

    expect(await rowsFor(tenantId), 'only the operator row remains')
      .toEqual([{ domain: shellHost, source: 'shell' }])
  }, 60_000)

  it('lists each domain with its source', async () => {
    const slug = `cdopdelb${STAMP}`
    const tenantId = await mkTenant(slug)
    const shellHost = `lshell-${STAMP}.example.com`
    const webHost = `lweb-${STAMP}.example.com`

    await registerCustomDomainByOperator(tenantId, shellHost)
    await proveThroughTheWebRoute(tenantId, webHost)

    const page = await withDb(tenantId, (db) => listCustomDomains(db, {}))
    const bySource = Object.fromEntries(page.domains.map((d) => [d.domain, d.source]))
    expect(bySource[shellHost], 'operator row').toBe('shell')
    expect(bySource[webHost], 'web-verified row').toBe('dns')
  }, 60_000)

  // A schema promoted before migration 131 has no `source` column and cannot hold shell rows,
  // so a missing column (42703) means every row is `dns` and the delete proceeds.
  it('a namespace schema without the source column still lists and removes', async () => {
    const slug = `cdopdelc${STAMP}`
    const tenantId = await mkTenant(slug)
    const host = `ns-${STAMP}.example.com`

    await proveThroughTheWebRoute(tenantId, host)
    await provisionNamespaceSchema(tenantId, admin)
    await promoteTenantToNamespace({ id: tenantId, slug, plan: 'pro', isolation: 'logical' } as Tenant, admin)
    await admin`UPDATE tenants SET isolation = 'namespace' WHERE id = ${tenantId}`
    // Simulate a schema promoted before migration 131.
    await admin.unsafe(`ALTER TABLE ${namespaceSchema(tenantId)}.custom_domains DROP COLUMN source`)

    const nsTenant = { id: tenantId, slug, plan: 'pro', isolation: 'namespace' } as Tenant
    const { acquireTenantDb } = await import('../db/index.js')
    const tdb = await acquireTenantDb(nsTenant)
    try {
      const page = await listCustomDomains(tdb, {})
      expect(page.domains.map((d) => d.source), 'no column means every row is dns').toEqual(['dns'])
      await expect(removeCustomDomain(tdb, { tenantId, domain: host }),
        'a missing column is not an error here')
        .resolves.toBeUndefined()
    } finally {
      await tdb.release()
    }
  }, 60_000)

  // Other errors must not be treated as "not a shell row". The stub returns a rejected promise,
  // like `postgres`, so the error reaches the route's `.catch()`.
  it('errors other than the missing column propagate', async () => {
    const slug = `cdopdeld${STAMP}`
    const tenantId = await mkTenant(slug)
    const host = `err-${STAMP}.example.com`
    await proveThroughTheWebRoute(tenantId, host)

    await withDb(tenantId, async (db) => {
      const boom = Object.assign(new Error('connection reset'), { code: '08006' })
      const broken = { ...db, sql: (() => Promise.reject(boom)) as unknown as typeof db.sql }
      await expect(removeCustomDomain(broken as typeof db, { tenantId, domain: host }))
        .rejects.toMatchObject({ code: '08006' })
    })
  }, 60_000)
})
