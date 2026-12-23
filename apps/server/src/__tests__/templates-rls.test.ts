import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'

afterAll(() => pool.end())

describe('cross-tenant RLS enforcement (templates)', () => {
  const tenantDev = { id: 'tenant_dev', slug: 'dev', isolation: 'logical' as const, seatQuantity: null, plan: 'free' }
  const admin = postgres(process.env.DATABASE_ADMIN_URL!)
  const devName = `tpl-dev-${Date.now().toString(36)}`
  const acmeName = `tpl-acme-${Date.now().toString(36)}`
  let acmeId = ''

  beforeAll(async () => {
    // Insert templates for both tenants as the admin role (bypasses RLS).
    await admin`INSERT INTO templates (tenant_id, name, body_md, scope, created_by) VALUES ('tenant_dev', ${devName}, '# dev', 'personal', 'user:dev')`
    const [a] = await admin<{ id: string }[]>`INSERT INTO templates (tenant_id, name, body_md, scope, created_by) VALUES ('tenant_acme', ${acmeName}, '# acme', 'tenant', 'user:acme') RETURNING id`
    acmeId = a.id
  }, 30_000)
  afterAll(async () => {
    await admin`DELETE FROM templates WHERE name IN (${devName}, ${acmeName})`.catch(() => {})
    await admin`DELETE FROM templates WHERE tenant_id = 'tenant_dev' AND name = 'tpl-evil'`.catch(() => {})
    await admin.end()
  }, 30_000)

  it('hides other tenants\' templates from reads, even by primary key', async () => {
    const db = await acquireTenantDb(tenantDev)
    try {
      const names = (await db.sql<{ name: string }[]>`SELECT name FROM templates`).map((r) => r.name)
      expect(names).toContain(devName)
      expect(names).not.toContain(acmeName)
      const byPk = await db.sql`SELECT id FROM templates WHERE id = ${acmeId}`
      expect(byPk.length).toBe(0)
    } finally {
      await db.release()
    }
  })

  it('refuses inserting a template for another tenant', async () => {
    const db = await acquireTenantDb(tenantDev)
    try {
      await expect(db.sql`INSERT INTO templates (tenant_id, name, body_md, scope, created_by) VALUES ('tenant_acme', 'tpl-evil', '# x', 'personal', 'user:dev')`)
        .rejects.toThrow()
    } finally {
      await db.release()
    }
  })

  it('cannot update or delete another tenant\'s template', async () => {
    const db = await acquireTenantDb(tenantDev)
    try {
      const del = await db.sql`DELETE FROM templates WHERE id = ${acmeId}`
      expect(del.count).toBe(0)
      const upd = await db.sql`UPDATE templates SET name = 'hijacked' WHERE id = ${acmeId}`
      expect(upd.count).toBe(0)
    } finally {
      await db.release()
    }
  })

  it('rejects an unknown scope', async () => {
    await expect(admin`INSERT INTO templates (tenant_id, name, body_md, scope, created_by) VALUES ('tenant_dev', 'tpl-bad-scope', '# x', 'galaxy', 'user:dev')`)
      .rejects.toThrow()
  })
})
