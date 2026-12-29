import postgres, { type Sql } from 'postgres'
import type { Tenant } from '@wikistead/types'
import { pool, releaseOnce, reserveTracked, setUp } from './pool.js'
import type { TenantDb } from './tenant-db.js'
import { requireAdminUrl } from './admin-url.js'

// Namespace isolation driver: a promoted tenant gets its own schema (`ns_<tenant>`) with a copy of
// every tenant-scoped table. Feature code is unchanged, since only `search_path` differs. RLS stays on
// inside the schema as defense in depth. Storage and search stay keyed by tenant id, and only database
// rows move on promotion.

// Schema and table names spliced into DDL are validated first to prevent injection.
const IDENT_RE = /^[a-z_][a-z0-9_]*$/
function assertIdent(name: string, what: string): string {
  if (!IDENT_RE.test(name) || name.length > 63) throw new Error(`unsafe ${what} identifier: ${JSON.stringify(name)}`)
  return name
}

// The schema name for a tenant: lowercased id, non-identifier chars mapped to '_', prefixed `ns_`.
export function namespaceSchema(tenantId: string): string {
  const sanitized = tenantId.toLowerCase().replace(/[^a-z0-9_]/g, '_')
  return assertIdent(`ns_${sanitized}`.slice(0, 63), 'namespace schema')
}

// Like acquireLogical (tenant-db.ts), but with search_path pointing at the tenant's schema.
// app.tenant_id is still set so the RLS policies apply even if a query reaches a public.* table.
export async function acquireNamespace(tenant: Tenant): Promise<TenantDb> {
  const schema = namespaceSchema(tenant.id)
  const searchPath = `${schema}, public`
  // Uses reserveTracked instead of pool.reserve (see pool.ts).
  const reserved = await reserveTracked()
  const release = releaseOnce(reserved, async () => {
    await reserved`SELECT set_config('search_path', 'public', false)`
    await reserved`SELECT set_config('app.tenant_id', '', false)`
  })
  await setUp(release, async () => {
    await reserved`SELECT set_config('search_path', ${searchPath}, false)`
    await reserved`SELECT set_config('app.tenant_id', ${tenant.id}, false)`
  })
  return {
    sql: reserved as unknown as Sql,
    tx<T>(fn: (sql: Sql) => Promise<T>): Promise<T> {
      return pool.begin(async (txSql) => {
        await txSql`SELECT set_config('search_path', ${searchPath}, true)`
        await txSql`SELECT set_config('app.tenant_id', ${tenant.id}, true)`
        return fn(txSql as unknown as Sql)
      }) as Promise<T>
    },
    release,
  }
}

// An admin connection for DDL; the runtime `app` role lacks those privileges. The caller must end() it.
function adminConnection(): Sql {
  return postgres(requireAdminUrl('namespace provisioning'), { max: 1, onnotice: () => {} })
}

// Tenant-scoped tables are those with the `tenant_isolation` policy, read from the live catalog so
// the list cannot drift from the migrations. Global tables (tenants, schema_migrations) have none.
async function tenantScopedTables(sql: Sql): Promise<string[]> {
  const rows = await sql<{ tablename: string }[]>`
    SELECT DISTINCT tablename FROM pg_policies
    WHERE schemaname = 'public' AND policyname = 'tenant_isolation'
    ORDER BY tablename`
  return rows.map((r) => assertIdent(r.tablename, 'tenant table'))
}

// Create the schema and copy the structure of every tenant-scoped table into it. `LIKE ... INCLUDING ALL`
// copies columns, defaults, constraints and indexes, but not foreign keys, policies or triggers.
// Idempotent and copies no data.
export async function provisionNamespaceSchema(tenantId: string, admin: Sql): Promise<void> {
  const schema = namespaceSchema(tenantId)
  const tables = await tenantScopedTables(admin)
  await admin.begin(async (tx) => {
    await tx.unsafe(`CREATE SCHEMA IF NOT EXISTS ${schema}`)
    await tx.unsafe(`GRANT USAGE ON SCHEMA ${schema} TO app`)
    for (const t of tables) {
      await tx.unsafe(`CREATE TABLE IF NOT EXISTS ${schema}.${t} (LIKE public.${t} INCLUDING ALL)`)
      // Re-apply RLS so a namespace tenant is never less protected than a logical one.
      await tx.unsafe(`ALTER TABLE ${schema}.${t} ENABLE ROW LEVEL SECURITY`)
      await tx.unsafe(`ALTER TABLE ${schema}.${t} FORCE ROW LEVEL SECURITY`)
      await tx.unsafe(`DROP POLICY IF EXISTS tenant_isolation ON ${schema}.${t}`)
      await tx.unsafe(`CREATE POLICY tenant_isolation ON ${schema}.${t} USING (tenant_id = current_setting('app.tenant_id', TRUE))`)
      await tx.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${schema}.${t} TO app`)
      // LIKE does not copy triggers. Without `revisions_prune` the revision history grows unbounded.
      // prune_revisions() uses `revisions` unqualified, so it follows search_path.
      if (t === 'revisions') {
        await tx.unsafe(`DROP TRIGGER IF EXISTS revisions_prune ON ${schema}.${t}`)
        await tx.unsafe(`CREATE TRIGGER revisions_prune AFTER INSERT ON ${schema}.${t} FOR EACH ROW EXECUTE FUNCTION prune_revisions()`)
      }
    }
  })
}

// Promote a tenant from logical to namespace isolation. Copies the rows and flips the registry flag
// in one transaction, so a failure leaves the tenant logical. The public rows are kept for rollback.
// This is a cold copy, so writes during the promotion are not handled.
export async function promoteTenantToNamespace(tenant: Tenant, injectedAdmin?: Sql): Promise<void> {
  if (tenant.isolation === 'namespace') return // already promoted
  const admin = injectedAdmin ?? adminConnection()
  const ownsConnection = injectedAdmin == null
  try {
    const schema = namespaceSchema(tenant.id)
    await provisionNamespaceSchema(tenant.id, admin)
    const tables = await tenantScopedTables(admin)
    await admin.begin(async (tx) => {
      // Scope the session to this tenant so FORCE RLS on the destination accepts the inserts.
      await tx`SELECT set_config('app.tenant_id', ${tenant.id}, true)`
      // The revisions_prune trigger calls prune_revisions(), which resolves `revisions` through
      // search_path. With public first it would prune the source rows kept for rollback.
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      for (const t of tables) {
        await tx.unsafe(
          `INSERT INTO ${schema}.${t} SELECT * FROM public.${t} WHERE tenant_id = $1 ON CONFLICT DO NOTHING`,
          [tenant.id],
        )
      }
      await tx`UPDATE tenants SET isolation = 'namespace' WHERE id = ${tenant.id}`
    })
  } finally {
    if (ownsConnection) await admin.end()
  }
}
