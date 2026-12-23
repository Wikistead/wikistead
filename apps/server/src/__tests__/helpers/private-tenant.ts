// A per-file tenant for suites that write per-(tenant, sub) state (factors, lockouts) or tenant-wide
// policy. dev-user is its admin, so the dev bearer works.
import type { Sql } from 'postgres'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'

export interface PrivateTenant {
  id: string
  slug: string
  /** Request headers: the dev bearer resolved onto this tenant. */
  H: { host: string; authorization: string; 'content-type': string }
  AUTH: { host: string; authorization: string }
  dispose: () => Promise<void>
}

const TUPLES = (id: string) => [
  { user: 'user:dev-user', relation: 'member', object: `tenant:${id}` },
  { user: 'user:dev-user', relation: 'admin', object: `tenant:${id}` },
]

/**
 * Create (idempotently) a tenant owned by this suite file, with dev-user seated as its admin.
 * `slug` must be unique per file (convention: `t` plus a short tag for the file), so two files never meet in it.
 */
export async function privateTenant(admin: Sql, slug: string, opts?: { plan?: string }): Promise<PrivateTenant> {
  const id = `tenant_${slug}`
  const plan = opts?.plan ?? 'business'
  await admin`INSERT INTO tenants (id, slug, plan) VALUES (${id}, ${slug}, ${plan})
              ON CONFLICT (slug) DO UPDATE SET plan = EXCLUDED.plan`
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${id}, 'dev-user', ${`dev-user@${slug}.test`}, 'admin')
              ON CONFLICT (tenant_id, sub) DO UPDATE SET role = 'admin', deactivated_at = NULL`
  await admin`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${id}, TRUE)
              ON CONFLICT (tenant_id) DO NOTHING`
  for (const t of TUPLES(id)) await writeTuples(fgaClient, [t]).catch(() => {})
  return {
    id,
    slug,
    H: { host: `${slug}.localhost`, authorization: 'Bearer dev-token', 'content-type': 'application/json' },
    AUTH: { host: `${slug}.localhost`, authorization: 'Bearer dev-token' },
    dispose: async () => {
      for (const t of TUPLES(id)) await deleteTuples(fgaClient, [t]).catch(() => {})
      // Read the table list from the database so new tables are included. Matching the `tenant_id`
      // column also catches tables without an FK to tenants.
      const tables = (await admin<{ table_name: string }[]>`
        SELECT DISTINCT table_name FROM information_schema.columns
          WHERE table_schema = 'public' AND column_name = 'tenant_id' AND table_name <> 'tenants'`
      ).map((r) => r.table_name)
      // Multiple passes because the FKs are NO ACTION.
      for (let pass = 0; pass < 6 && tables.length; pass++) {
        for (const table of [...tables]) {
          try {
            await admin.unsafe(`DELETE FROM ${table} WHERE tenant_id = $1`, [id])
            tables.splice(tables.indexOf(table), 1)
          } catch { /* still referenced: try again next pass */ }
        }
      }
      if (tables.length > 0) {
        // A tenant left behind would be reused with stale rows by the next run.
        throw new Error(
          `privateTenant(${slug}) dispose: ${tables.length} table(s) still reference tenant_id after 6 passes: ${tables.join(', ')}`,
        )
      }
      await admin`DELETE FROM tenants WHERE id = ${id}`
    },
  }
}
