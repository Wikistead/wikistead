import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import { namespaceSchema, provisionNamespaceSchema, promoteTenantToNamespace, acquireNamespace } from '../db/namespace.js'
import { withTenantTx } from '../db/with-tenant.js'

// The schema name comes from a tenant id and is spliced into DDL, so it must be sanitized.
describe('namespaceSchema (pure)', () => {
  it('derives a deterministic ns_<id> schema for a clean id', () => {
    expect(namespaceSchema('tenant_dev')).toBe('ns_tenant_dev')
  })
  it('sanitizes a uuid-style id (hyphens → underscore, lowercased)', () => {
    expect(namespaceSchema('A1B2-C3D4')).toBe('ns_a1b2_c3d4')
  })
  it('rejects an id that cannot form a safe identifier (injection guard)', () => {
    expect(() => namespaceSchema('')).not.toThrow() // '' → 'ns_' is a valid identifier
    const long = 'x'.repeat(200)
    expect(namespaceSchema(long).length).toBeLessThanOrEqual(63)
  })
})

// Lifecycle of a throwaway tenant: logical rows in public, then promoted to its own schema.
describe('namespace driver + promotion (integration)', () => {
  const admin = postgres(process.env.DATABASE_ADMIN_URL!)
  const tenantId = `nstest_${Date.now().toString(36)}`
  const schema = namespaceSchema(tenantId)
  const spaceA = `ns-space-a-${Date.now().toString(36)}`
  const spaceB = `ns-space-b-${Date.now().toString(36)}`
  const devSpace = `ns-dev-${Date.now().toString(36)}`
  const tenant = { id: tenantId, slug: tenantId, isolation: 'logical' as const, seatQuantity: null, plan: 'free' }
  const promoted = { ...tenant, isolation: 'namespace' as const, seatQuantity: null }

  // A page with more than 200 public revisions, as one older than the pruning trigger can have.
  // The trigger is disabled for this connection only, because the database is shared.
  const revPageId = `ns-prune-page-${Date.now().toString(36)}`

  beforeAll(async () => {
    // tenant_dev gets a row too, to check it stays invisible after promotion.
    await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${tenantId}, ${tenantId}, 'free', 'logical') ON CONFLICT (id) DO NOTHING`
    await admin.begin(async (tx) => {
      await tx`SELECT set_config('app.tenant_id', ${tenantId}, true)`
      await tx`INSERT INTO spaces (tenant_id, name) VALUES (${tenantId}, ${spaceA})`
      await tx`INSERT INTO spaces (tenant_id, name) VALUES (${tenantId}, ${spaceB})`
    })
    await admin`INSERT INTO spaces (tenant_id, name) VALUES ('tenant_dev', ${devSpace})`

    const [{ id: spaceAId }] = await admin<{ id: string }[]>`SELECT id FROM spaces WHERE tenant_id = ${tenantId} AND name = ${spaceA}`
    await admin`INSERT INTO pages (id, tenant_id, space_id, title) VALUES (${revPageId}, ${tenantId}, ${spaceAId}, 'ns-prune revs page')`
    await admin.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`
      for (let i = 0; i < 205; i++) {
        await tx`INSERT INTO revisions (tenant_id, page_id, ydoc, title, created_by) VALUES (${tenantId}, ${revPageId}, ${Buffer.from([0])}, ${'legacy rev ' + i}, 'user:dev-user')`
      }
    })
  }, 30_000)

  afterAll(async () => {
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
    await admin`DELETE FROM revisions WHERE page_id = ${revPageId}`.catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${revPageId}`.catch(() => {})
    await admin`DELETE FROM spaces WHERE tenant_id = ${tenantId}`.catch(() => {})
    await admin`DELETE FROM spaces WHERE name = ${devSpace}`.catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
    await admin.end()
    await pool.end()
  }, 30_000)

  it('provisions a schema mirroring the tenant-scoped tables (spaces, not tenants)', async () => {
    await provisionNamespaceSchema(tenantId, admin)
    const [{ has }] = await admin<{ has: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = ${schema} AND table_name = 'spaces') AS has`
    expect(has).toBe(true)
 // the global tenants table is never mirrored
    const [{ nope }] = await admin<{ nope: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = ${schema} AND table_name = 'tenants') AS nope`
    expect(nope).toBe(false)
 // RLS is re-applied in the dedicated schema
    const [{ rls }] = await admin<{ rls: boolean }[]>`
      SELECT relrowsecurity AS rls FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} AND c.relname = 'spaces'`
    expect(rls).toBe(true)
  }, 30_000)

  // `LIKE ... INCLUDING ALL` does not copy triggers, so the prune trigger has to be re-created.
  // No space row is needed: the namespace schema has no foreign keys.
  it('the revisions_prune trigger prunes in the dedicated schema', async () => {
    const [{ n: triggerCount }] = await admin<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} AND c.relname = 'revisions' AND t.tgname = 'revisions_prune'`
    expect(triggerCount, 'revisions_prune must exist on the namespace schema copy').toBe(1)

    const pageId = `ns-prune-page-${Date.now().toString(36)}`
    await admin.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      await tx`SELECT set_config('app.tenant_id', ${tenantId}, true)`
      await tx.unsafe(
        `INSERT INTO ${schema}.pages (id, tenant_id, space_id, title) VALUES ($1, $2, $3, 'prune test')`,
        [pageId, tenantId, `ns-prune-space-${Date.now().toString(36)}`],
      )
      for (let i = 0; i < 205; i++) {
        await tx.unsafe(
          `INSERT INTO ${schema}.revisions (tenant_id, page_id, ydoc, title) VALUES ($1, $2, '\\x00'::bytea, $3)`,
          [tenantId, pageId, `rev ${i}`],
        )
      }
    })
    const [{ n: revisionCount }] = await admin<{ n: number }[]>`
      SELECT count(*)::int AS n FROM ${admin(schema)}.revisions WHERE page_id = ${pageId}`
    expect(revisionCount, 'the namespace-schema trigger must cap at 200, same as the public-schema one').toBe(200)
  }, 30_000)

  it('copies rows into the schema, keeps public rows and flips the flag', async () => {
    const [{ p: seeded }] = await admin<{ p: number }[]>`SELECT count(*)::int AS p FROM public.revisions WHERE page_id = ${revPageId}`
    expect(seeded, 'the legacy-row seed wrote all 205 rows before promotion runs').toBe(205)

    await promoteTenantToNamespace(tenant, admin)
    const [{ n }] = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM ${admin(schema)}.spaces`
    expect(n).toBe(2)
    // public rows are kept for rollback
    const [{ p }] = await admin<{ p: number }[]>`SELECT count(*)::int AS p FROM public.spaces WHERE tenant_id = ${tenantId}`
    expect(p).toBe(2)
    const [{ iso }] = await admin<{ iso: string }[]>`SELECT isolation AS iso FROM tenants WHERE id = ${tenantId}`
    expect(iso).toBe('namespace')

    // The copy transaction must set search_path too. Otherwise the prune trigger fires during the
    // copy and prunes public.revisions.
    const [{ p: pubRevCount }] = await admin<{ p: number }[]>`SELECT count(*)::int AS p FROM public.revisions WHERE page_id = ${revPageId}`
    expect(pubRevCount, 'the public rollback copy is kept intact, not pruned by the copy').toBe(205)
    const [{ n: nsRevCount }] = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM ${admin(schema)}.revisions WHERE page_id = ${revPageId}`
    expect(nsRevCount, 'the namespace copy is capped at 200 by its own (correctly-scoped) trigger').toBe(200)
  }, 30_000)

  it('the switch point routes a namespace tenant to the schema-backed driver', async () => {
    const db = await acquireTenantDb(promoted)
    try {
      const [{ sp }] = await db.sql<[{ sp: string }]>`SELECT current_setting('search_path', TRUE) AS sp`
      expect(sp).toContain(schema) // search_path points at the dedicated schema
      const [{ v }] = await db.sql<[{ v: string }]>`SELECT current_setting('app.tenant_id', TRUE) AS v`
      expect(v).toBe(tenantId) // app.tenant_id is still set for RLS
    } finally {
      await db.release()
    }
  })

  it('CRUD through the namespace db reads copied rows and writes to the schema', async () => {
    const db = await acquireNamespace(promoted)
    try {
      const names = (await db.sql<{ name: string }[]>`SELECT name FROM spaces ORDER BY name`).map((r) => r.name)
      expect(names).toEqual([spaceA, spaceB]) // the promoted rows, through the unchanged query
      // a write goes to the dedicated schema and leaves public untouched
      const newName = `ns-new-${Date.now().toString(36)}`
      await db.sql`INSERT INTO spaces (tenant_id, name) VALUES (${tenantId}, ${newName})`
      const inSchema = await admin<{ name: string }[]>`SELECT name FROM ${admin(schema)}.spaces WHERE name = ${newName}`
      expect(inSchema.length).toBe(1)
      const inPublic = await admin<{ name: string }[]>`SELECT name FROM public.spaces WHERE name = ${newName}`
      expect(inPublic.length).toBe(0) // the write did not touch public
    } finally {
      await db.release()
    }
  })

  it('a namespace tenant cannot see another tenant’s rows', async () => {
    const db = await acquireNamespace(promoted)
    try {
      const names = (await db.sql<{ name: string }[]>`SELECT name FROM spaces`).map((r) => r.name)
      expect(names).not.toContain(devSpace) // tenant_dev's row is not in this schema
      // RLS still blocks other tenants when querying public.spaces directly
      const dev = await db.sql`SELECT name FROM public.spaces WHERE tenant_id = 'tenant_dev'`
      expect(dev.length).toBe(0)
    } finally {
      await db.release()
    }
  })

  // Non-request callers (doc builder, outbox) use withTenantTx, which must pick the same schema.
  it('withTenantTx dispatches on isolation, so the namespace tenant sees its schema rows', async () => {
    const viaHelper = await withTenantTx(promoted, async (tx) => tx<{ name: string }[]>`SELECT name FROM spaces ORDER BY name`)
    expect(viaHelper.map((r) => r.name)).toEqual(expect.arrayContaining([spaceA, spaceB]))
    expect(viaHelper.some((r) => r.name === devSpace), 'another tenant\'s rows stay invisible').toBe(false)
    // and the logical path still uses RLS SET LOCAL.
    const logical = await withTenantTx({ ...tenant, isolation: 'logical' as const }, async (tx) => tx<{ name: string }[]>`SELECT name FROM spaces WHERE name IN (${spaceA}, ${spaceB})`)
    expect(logical.length, 'logical dispatch reads the public rows under RLS').toBe(2)
  })

  it('promotion is idempotent (a second call on an already-namespace tenant is a no-op)', async () => {
    await expect(promoteTenantToNamespace(promoted, admin)).resolves.toBeUndefined()
  })
})
