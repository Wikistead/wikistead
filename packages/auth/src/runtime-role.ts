// Row-level security only isolates tenants if the runtime role is subject to it. Superusers and
// BYPASSRLS roles skip RLS, and a table owner can disable it, so a process connecting as any of
// these refuses to start. Shared by the API server and collab. There is intentionally no override.
// Admin tasks use DATABASE_ADMIN_URL.

/** The one shape of `postgres.Sql` this needs: a tagged template that resolves to rows. */
export type RoleProbeSql = (strings: TemplateStringsArray, ...values: never[]) => PromiseLike<readonly unknown[]>

export class PrivilegedRuntimeRoleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PrivilegedRuntimeRoleError'
  }
}

const RUNBOOK = 'Connect DATABASE_URL as the restricted "app" role (the admin role belongs in DATABASE_ADMIN_URL, used only by the migration runner and operator commands). '
  + 'An existing install initialised with POSTGRES_USER=app moves by recreating the database and restoring into it — see "Moving an existing install to the restricted database role" in the self-hosting guide.'

export async function assertRuntimeRoleRestricted(sql: RoleProbeSql, what = 'this process'): Promise<void> {
  const [role] = await sql`SELECT current_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user` as { name: string; rolsuper: boolean; rolbypassrls: boolean }[]
  if (!role) throw new PrivilegedRuntimeRoleError(`refused to start: ${what}'s database role is not in pg_roles`)
  if (role.rolsuper || role.rolbypassrls) {
    const what2 = role.rolsuper ? 'is a superuser' : 'has BYPASSRLS'
    throw new PrivilegedRuntimeRoleError(
      `refused to start: ${what} connects to the database as "${role.name}", which ${what2}, so row-level security does not apply to it and a query that forgot its tenant predicate would read every tenant. ${RUNBOOK}`,
    )
  }
  // A table owner can turn the policies off. pg_temp_* and pg_toast* are per-session internals, separate from tenant tables.
  const owned = await sql`
    SELECT n.nspname || '.' || c.relname AS rel
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg\\_temp\\_%'
      AND n.nspname NOT LIKE 'pg\\_toast%'
    ORDER BY 1
    LIMIT 5` as { rel: string }[]
  if (owned.length > 0) {
    throw new PrivilegedRuntimeRoleError(
      `refused to start: ${what} connects as "${role.name}", which owns ${owned.length === 5 ? 'at least 5' : owned.length} relation(s) (${owned.map((o) => o.rel).join(', ')}). `
      + `An owner can disable row-level security on its own tables, so the runtime role must own nothing — the tables belong to the admin role that ran the migrations. ${RUNBOOK}`,
    )
  }
}
