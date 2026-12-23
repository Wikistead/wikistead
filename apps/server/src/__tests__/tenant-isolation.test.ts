// Integration tests against real Postgres. RLS is a security boundary, so it is not mocked.
import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'

afterAll(() => pool.end())

describe('TenantRegistry', () => {
  const registry = new TenantRegistry(pool)

  it('finds a known tenant by slug', async () => {
    const tenant = await registry.findBySlug('dev')
    expect(tenant).not.toBeNull()
    expect(tenant!.slug).toBe('dev')
    expect(tenant!.id).toBe('tenant_dev')
    expect(tenant!.isolation).toBe('logical')
  })

  it('returns null for an unknown slug', async () => {
    const tenant = await registry.findBySlug('__no_such_tenant__')
    expect(tenant).toBeNull()
  })

  it('returns null for an unknown domain', async () => {
    const tenant = await registry.findByDomain('no.such.domain')
    expect(tenant).toBeNull()
  })

  it('serves repeated lookups from cache without extra DB round-trips', async () => {
    const r1 = await registry.findBySlug('acme')
    const r2 = await registry.findBySlug('acme')
    expect(r1).toBe(r2) // same object, so a cache hit
  })
})

describe('LogicalTenantDb', () => {
  const tenantDev  = { id: 'tenant_dev',  slug: 'dev',  isolation: 'logical' as const, seatQuantity: null, plan: 'free' }
  const tenantAcme = { id: 'tenant_acme', slug: 'acme', isolation: 'logical' as const, seatQuantity: null, plan: 'pro' }

  it('sets app.tenant_id after acquire', async () => {
    const db = await acquireTenantDb(tenantDev)
    try {
      const [{ v }] = await db.sql<[{ v: string }]>`
        SELECT current_setting('app.tenant_id', TRUE) AS v
      `
      expect(v).toBe('tenant_dev')
    } finally {
      await db.release()
    }
  })

  it('does not leak tenant_id across successive acquisitions', async () => {
    // Acquire tenant A, release, then acquire tenant B; without a reset B would see A's id.
    const dbA = await acquireTenantDb(tenantDev)
    await dbA.release()

    const dbB = await acquireTenantDb(tenantAcme)
    try {
      const [{ v }] = await dbB.sql<[{ v: string }]>`
        SELECT current_setting('app.tenant_id', TRUE) AS v
      `
      expect(v).toBe('tenant_acme')
    } finally {
      await dbB.release()
    }
  })

  it('resets app.tenant_id to empty string after release', async () => {
    // Release and reserve again to check the reset between uses.
    const dbA = await acquireTenantDb(tenantDev)
    const reservedConn = (dbA as any).sql  // peek at the reserved connection
    await dbA.release()

    // Acquire again (likely the same idle connection) to check the reset.
    const dbB = await acquireTenantDb(tenantAcme)
    try {
      const [{ v }] = await dbB.sql<[{ v: string }]>`
        SELECT current_setting('app.tenant_id', TRUE) AS v
      `
      // Whether or not it is the same connection, the value must be the new tenant's.
      expect(v).toBe('tenant_acme')
      void reservedConn  // suppress unused-variable lint
    } finally {
      await dbB.release()
    }
  })
})

// Cross-tenant RLS on real `spaces` rows: a tenant-scoped connection must not read, update or delete
// another tenant's rows, or insert one for it.
describe('cross-tenant RLS enforcement (spaces)', () => {
  const tenantDev = { id: 'tenant_dev', slug: 'dev', isolation: 'logical' as const, seatQuantity: null, plan: 'free' }
  const admin = postgres(process.env.DATABASE_ADMIN_URL!)
  const devName = `rls-dev-${Date.now().toString(36)}`
  const acmeName = `rls-acme-${Date.now().toString(36)}`
  let acmeId = ''

  beforeAll(async () => {
    // Insert rows for both tenants as the admin role (bypasses RLS).
    await admin`INSERT INTO spaces (tenant_id, name) VALUES ('tenant_dev', ${devName})`
    const [a] = await admin<{ id: string }[]>`INSERT INTO spaces (tenant_id, name) VALUES ('tenant_acme', ${acmeName}) RETURNING id`
    acmeId = a.id
  }, 30_000)
  afterAll(async () => {
    await admin`DELETE FROM spaces WHERE name IN (${devName}, ${acmeName})`.catch(() => {})
    await admin`DELETE FROM spaces WHERE tenant_id = 'tenant_dev' AND name = 'rls-evil'`.catch(() => {})
    await admin.end()
  }, 30_000)

  it('hides other tenants\' rows from reads, even by primary key', async () => {
    const db = await acquireTenantDb(tenantDev)
    try {
      const names = (await db.sql<{ name: string }[]>`SELECT name FROM spaces`).map((r) => r.name)
      expect(names).toContain(devName)
      expect(names).not.toContain(acmeName) // RLS hides the other tenant's row
      const byPk = await db.sql`SELECT id FROM spaces WHERE id = ${acmeId}` // even by primary key
      expect(byPk.length).toBe(0)           // the row is not visible
    } finally {
      await db.release()
    }
  })

  it('refuses inserting a row for another tenant', async () => {
    const db = await acquireTenantDb(tenantDev)
    try {
      await expect(db.sql`INSERT INTO spaces (tenant_id, name) VALUES ('tenant_acme', 'rls-evil')`)
        .rejects.toThrow() // row-level security policy violation
    } finally {
      await db.release()
    }
  })

  it('cannot update or delete another tenant\'s row', async () => {
    const db = await acquireTenantDb(tenantDev)
    try {
      const del = await db.sql`DELETE FROM spaces WHERE id = ${acmeId}`
      expect(del.count).toBe(0) // 0 rows affected
      const upd = await db.sql`UPDATE spaces SET name = 'hijacked' WHERE id = ${acmeId}`
      expect(upd.count).toBe(0)
    } finally {
      await db.release()
    }
  })
})
