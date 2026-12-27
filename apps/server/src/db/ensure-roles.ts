import postgres from 'postgres'

// The migration runner manages the database roles the application needs, since initdb scripts only run on
// a fresh volume. Called from migrate.ts under the advisory lock (so concurrent runners do not race CREATE ROLE),
// or alone as `migrate --ensure-roles`.
//
// The mode depends on the connecting principal:
//   - a superuser runs in `ensure` mode: create what is missing and fix drift.
//   - any other admin (BYPASSRLS + CREATEROLE) runs in `verify` mode: a Postgres operator owns the roles, so
//     this only reads and refuses on mismatch.
// A role that is already correct issues no statement, and an existing role's password is never changed.

/** The runtime role's name is fixed: fifty-five migrations `GRANT … TO app`. (`opts.runtimeRole` exists for tests only.) */
export const RUNTIME_ROLE = 'app'
/** Migration 074's group role. A restore from a dump does not re-run 074, so ensure mode re-creates it. */
export const OPERATOR_RO_ROLE = 'operator_ro'
/** PostgreSQL's BOOTSTRAP_SUPERUSERID: the initial user of a cluster, which cannot be demoted. */
const BOOTSTRAP_OID = 10

export class EnsureRolesRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EnsureRolesRefusal'
  }
}

export interface RolePrincipal { name: string; superuser: boolean; bypassRls: boolean; createRole: boolean }
export type EnsureMode = 'ensure' | 'verify'

/**
 * The admin principal is a superuser, or a role with both BYPASSRLS and CREATEROLE. Anything else is refused with
 * what is missing. (Cross-tenant scripts use `assertBypassesRls` in pool.ts, which needs only the bypass.)
 */
export async function assertAdminPrincipal(sql: postgres.Sql): Promise<{ principal: RolePrincipal; mode: EnsureMode }> {
  const [row] = await sql<{ name: string; rolsuper: boolean; rolbypassrls: boolean; rolcreaterole: boolean }[]>`
    SELECT rolname AS name, rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = current_user`
  if (!row) throw new EnsureRolesRefusal('ensure-roles: the connection\'s role is not in pg_roles')
  const principal: RolePrincipal = { name: row.name, superuser: row.rolsuper, bypassRls: row.rolbypassrls, createRole: row.rolcreaterole }
  if (principal.superuser) return { principal, mode: 'ensure' }
  const missing = [principal.bypassRls ? null : 'BYPASSRLS', principal.createRole ? null : 'CREATEROLE'].filter(Boolean)
  if (missing.length > 0) {
    throw new EnsureRolesRefusal(
      `ensure-roles: DATABASE_ADMIN_URL connects as "${principal.name}", which is not an admin principal: it must be a superuser, `
      + `or hold both BYPASSRLS and CREATEROLE — it lacks ${missing.join(' and ')}. Grant it (ALTER ROLE ${principal.name} ${missing.join(' ')}) `
      + 'or point DATABASE_ADMIN_URL at the role that has them.',
    )
  }
  return { principal, mode: 'verify' }
}

export interface RoleUrl { user: string; password: string; host: string; port: string; database: string }

function parseRoleUrl(raw: string, name: 'DATABASE_URL' | 'DATABASE_ADMIN_URL'): RoleUrl {
  let u: URL
  try { u = new URL(raw) } catch { throw new EnsureRolesRefusal(`ensure-roles: ${name} is not a valid connection URL`) }
  return {
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    host: u.hostname,
    port: u.port || '5432',
    database: decodeURIComponent(u.pathname.replace(/^\//, '')),
  }
}

/**
 * The checks that need only the two URLs the process was given (so a runbook that changes one must change both):
 * both present, different principals, the same server and database. Returns the runtime role's name and password.
 */
export function checkRoleUrls(env: NodeJS.ProcessEnv): { admin: RoleUrl; runtime: RoleUrl } {
  const adminRaw = env.DATABASE_ADMIN_URL
  const runtimeRaw = env.DATABASE_URL
  for (const [name, v] of [['DATABASE_ADMIN_URL', adminRaw], ['DATABASE_URL', runtimeRaw]] as const) {
    if (typeof v !== 'string' || v.trim() === '') {
      throw new EnsureRolesRefusal(
        `ensure-roles: ${name} is required and is not set. It needs both: DATABASE_ADMIN_URL is the connection it acts on, and DATABASE_URL `
        + 'names the runtime role and its password. There is no guessing which role to create.',
      )
    }
  }
  const admin = parseRoleUrl(adminRaw!, 'DATABASE_ADMIN_URL')
  const runtime = parseRoleUrl(runtimeRaw!, 'DATABASE_URL')
  if (admin.user === runtime.user) {
    throw new EnsureRolesRefusal(
      `ensure-roles: DATABASE_URL and DATABASE_ADMIN_URL are the same role ("${admin.user}"). The runtime role must not be the admin: `
      + 'a superuser (or a BYPASSRLS role) bypasses row-level security, which is the layer this refuses to lose. '
      + 'Give DATABASE_URL the restricted "app" role and DATABASE_ADMIN_URL the privileged one.',
    )
  }
  if (admin.host !== runtime.host || admin.port !== runtime.port || admin.database !== runtime.database) {
    throw new EnsureRolesRefusal(
      `ensure-roles: DATABASE_URL (${runtime.host}:${runtime.port}/${runtime.database}) and DATABASE_ADMIN_URL (${admin.host}:${admin.port}/${admin.database}) `
      + 'name different servers or databases. Both must point at the same one — a runbook that changes one URL must change the other.',
    )
  }
  return { admin, runtime }
}

/** Each connection, with a note on where the Docker Compose bundle takes its password from. */
const PASSWORD_SOURCE = {
  DATABASE_ADMIN_URL: 'DATABASE_ADMIN_URL; with Docker Compose, POSTGRES_PASSWORD in .env',
  DATABASE_URL: 'DATABASE_URL; with Docker Compose, POSTGRES_APP_PASSWORD in .env',
  OPENFGA_DATASTORE_URI: 'OPENFGA_DATASTORE_URI',
} as const

/**
 * Runs `use` and turns a rejected password (28P01) into a refusal that says what to do. Any other error passes through.
 * PostgreSQL reads POSTGRES_PASSWORD only when it creates the data directory, so editing a password in the
 * configuration alone locks the application out.
 */
export async function explainRejectedPassword<T>(name: keyof typeof PASSWORD_SOURCE, user: string, use: () => Promise<T>): Promise<T> {
  try { return await use() } catch (e) {
    if ((e as { code?: string })?.code !== '28P01') throw e
    throw new EnsureRolesRefusal(
      `The database refused the password of "${user}" (${PASSWORD_SOURCE[name]}).\n`
      + 'Changing a password in the configuration does not change it in the database. Do one of these, then start again:\n'
      + '  - put the previous password back in the configuration, or\n'
      + '  - set the new password in the database too. With Docker Compose:\n'
      + `      docker compose exec postgres psql -U postgres -c '\\password ${user}'\n`
      + 'See "Changing passwords" in docs/self-hosting.md.',
    )
  }
}

/** Opens one connection as a role the application will use, so a wrong password stops here and not in a restarting service. */
export async function assertRoleLogin(name: keyof typeof PASSWORD_SOURCE, user: string, connect: () => postgres.Sql): Promise<void> {
  const sql = connect()
  try {
    await explainRejectedPassword(name, user, () => sql`SELECT 1`)
  } finally {
    await sql.end({ timeout: 1 })
  }
}

/** The same check for the runtime role, on the URL the servers will use. */
export function assertRuntimeLogin(user: string): Promise<void> {
  return assertRoleLogin('DATABASE_URL', user, () => postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} }))
}

interface RoleRow {
  oid: number
  rolsuper: boolean
  rolbypassrls: boolean
  rolcreatedb: boolean
  rolcreaterole: boolean
  rolinherit: boolean
  rolcanlogin: boolean
}

function drift(r: RoleRow): string[] {
  const out: string[] = []
  if (!r.rolcanlogin) out.push('NOLOGIN')
  if (r.rolsuper) out.push('SUPERUSER')
  if (r.rolcreatedb) out.push('CREATEDB')
  if (r.rolcreaterole) out.push('CREATEROLE')
  if (r.rolbypassrls) out.push('BYPASSRLS')
  if (r.rolinherit) out.push('INHERIT')
  return out
}

async function readRole(sql: postgres.Sql, name: string): Promise<RoleRow | undefined> {
  const [row] = await sql<RoleRow[]>`
    SELECT oid::int AS oid, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolinherit, rolcanlogin FROM pg_roles WHERE rolname = ${name}`
  return row
}

function isRoleExists(e: unknown): boolean {
  const code = (e as { code?: string })?.code
  return code === '42710' || code === '23505'
}

export interface EnsureRolesReport { mode: EnsureMode; principal: string; created: string[]; aligned: string[] }

export async function ensureRoles(
  sql: postgres.Sql,
  runtime: { user: string; password: string },
  log: (m: string) => void = () => {},
  opts: { runtimeRole?: string; operatorRole?: string } = {},
): Promise<EnsureRolesReport> {
  const role = opts.runtimeRole ?? RUNTIME_ROLE
  const operatorRole = opts.operatorRole ?? OPERATOR_RO_ROLE
  if (runtime.user !== role) {
    throw new EnsureRolesRefusal(
      `ensure-roles: DATABASE_URL connects as "${runtime.user}", but the runtime role is "${role}" — the migrations grant to it by name. Rename the role or fix the URL.`,
    )
  }
  const { principal, mode } = await assertAdminPrincipal(sql)
  const report: EnsureRolesReport = { mode, principal: principal.name, created: [], aligned: [] }

  for (let attempt = 0; ; attempt++) {
    const existing = await readRole(sql, role)
    if (!existing) {
      if (mode === 'verify') {
        throw new EnsureRolesRefusal(
          `ensure-roles: the runtime role "${role}" does not exist, and "${principal.name}" is not a superuser, so this runner does not create roles `
          + `(an operator owns them). Create it, or apply the manifest that declares it (for a Postgres operator, the role list in its cluster manifest): `
          + `CREATE ROLE ${role} WITH LOGIN PASSWORD '…' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT.`,
        )
      }
      // A password cannot be a bind parameter in DDL; the server quotes it (format %L), so no client-side escaping is trusted.
      const [{ ddl }] = await sql<{ ddl: string }[]>`
        SELECT format('CREATE ROLE %I WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT', ${role}::text, ${runtime.password}::text) AS ddl`
      try {
        await sql.unsafe(ddl)
        report.created.push(role)
        log(`ensure-roles: created role ${role}`)
      } catch (e) {
        // Created concurrently by someone else: read again. A race inside the catalog reports 23505 instead of 42710.
        if (isRoleExists(e) && attempt < 3) continue
        throw e
      }
      break
    }
    const wrong = drift(existing)
    if (wrong.length > 0) {
      if (mode === 'verify') {
        throw new EnsureRolesRefusal(
          `ensure-roles: the runtime role "${role}" has attributes it must not have (${wrong.join(', ')}), and "${principal.name}" is not a superuser, `
          + 'so this runner does not alter roles. Fix it where the role is declared (for a Postgres operator, the role list in its cluster manifest).',
        )
      }
      if (existing.oid === BOOTSTRAP_OID) {
        throw new EnsureRolesRefusal(
          `ensure-roles: "${role}" is this cluster's bootstrap superuser (POSTGRES_USER), which PostgreSQL will not demote (ERROR: permission denied to alter role). `
          + 'Recreate the cluster with POSTGRES_USER=postgres and restore the data into it from a backup.',
        )
      }
      try {
        await sql.unsafe(`ALTER ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT`)
      } catch (e) {
        if ((e as { code?: string })?.code === '42501') {
          throw new EnsureRolesRefusal(
            `ensure-roles: "${principal.name}" cannot alter the role "${role}" (${wrong.join(', ')}): permission denied. That role is managed elsewhere — `
            + 'fix its attributes where it is declared (for a Postgres operator, the role list in its cluster manifest).',
          )
        }
        throw e
      }
      report.aligned.push(role)
      log(`ensure-roles: aligned role ${role} (was ${wrong.join(', ')})`)
    }
    break
  }

  if (mode === 'verify') return report

  // Ensure mode only. Reads first, so a role that is already right issues no statement.
  const [{ usage }] = await sql<{ usage: boolean }[]>`SELECT has_schema_privilege(${role}::text, 'public', 'USAGE') AS usage`
  if (!usage) await sql.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`)
  // A restore from a dump does not re-run migration 074, so re-create `operator_ro` here or the restored grants fail.
  const [ro] = await sql<{ present: boolean }[]>`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${operatorRole}) AS present`
  if (!ro!.present) {
    try {
      await sql.unsafe(`CREATE ROLE ${operatorRole} NOLOGIN NOBYPASSRLS`)
      report.created.push(operatorRole)
      log(`ensure-roles: created role ${operatorRole}`)
    } catch (e) {
      if (!isRoleExists(e)) throw e // already made by someone else: fine
    }
  }
  return report
}

// ── OpenFGA's datastore role ─────────────────────────────────────────────────────────────────────────────────────────────────
// OpenFGA gets a least-privilege role that owns its database and nothing else: no superuser, CREATEDB, CREATEROLE or
// BYPASSRLS, and NOINHERIT. Same two modes as the runtime role.
//
// The role is read from OPENFGA_DATASTORE_URI, the same URI OpenFGA uses. If it is not set, there is nothing to do.

/** The role name the shipped manifests give OpenFGA. Any other name in OPENFGA_DATASTORE_URI is honoured. */
export const OPENFGA_ROLE = 'openfga'
const FGA_ATTRS = 'NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT'

export type OpenFgaTarget =
  | { kind: 'absent' }
  | { kind: 'elsewhere'; fga: RoleUrl }
  | { kind: 'here'; fga: RoleUrl }

/**
 * What the runner is to do about OpenFGA's role, from the URLs alone. Refuses the shapes that defeat the point: OpenFGA
 * connecting as the admin principal, as the runtime role, or into the application's database. A datastore on another server
 * is left untouched and reported, because the runner holds no credential there.
 */
export function checkOpenFgaUrl(env: NodeJS.ProcessEnv, admin: RoleUrl, runtime: RoleUrl): OpenFgaTarget {
  const raw = env.OPENFGA_DATASTORE_URI
  if (typeof raw !== 'string' || raw.trim() === '') return { kind: 'absent' }
  let u: URL
  try { u = new URL(raw) } catch { throw new EnsureRolesRefusal('ensure-roles: OPENFGA_DATASTORE_URI is not a valid connection URL') }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') return { kind: 'absent' }
  const fga: RoleUrl = {
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    host: u.hostname,
    port: u.port || '5432',
    database: decodeURIComponent(u.pathname.replace(/^\//, '')),
  }
  if (fga.user === '' || fga.database === '') {
    throw new EnsureRolesRefusal('ensure-roles: OPENFGA_DATASTORE_URI must name both a role and a database (postgres://openfga:…@host:5432/openfga).')
  }
  if (fga.host !== admin.host || fga.port !== admin.port) return { kind: 'elsewhere', fga }
  if (fga.user === admin.user) {
    throw new EnsureRolesRefusal(
      `ensure-roles: OPENFGA_DATASTORE_URI connects as "${fga.user}", the admin principal. OpenFGA needs only its own database: give it `
      + `a role of its own ("${OPENFGA_ROLE}") that owns that database and nothing else, and put that role in the URI.`,
    )
  }
  if (fga.user === runtime.user) {
    throw new EnsureRolesRefusal(
      `ensure-roles: OPENFGA_DATASTORE_URI connects as "${fga.user}", the application's runtime role. The two must be different roles, `
      + `so neither holds the other's data: give OpenFGA its own role ("${OPENFGA_ROLE}") and put it in the URI.`,
    )
  }
  if (fga.database === admin.database) {
    throw new EnsureRolesRefusal(
      `ensure-roles: OPENFGA_DATASTORE_URI names the application's database ("${fga.database}"). OpenFGA's tuples live in a database of `
      + 'their own, which its role owns — point the URI at that database (usually `openfga`).',
    )
  }
  return { kind: 'here', fga }
}

interface OwnedRow { kind: string; schema: string; name: string }

const USER_SCHEMA = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'`

/** Relations in OpenFGA's database that its role does not own. Extension members are the extension's business. */
async function foreignRelations(db: postgres.Sql, role: string, kinds: string[]): Promise<OwnedRow[]> {
  const rows = await db.unsafe<OwnedRow[]>(
    `SELECT c.relkind::text AS kind, n.nspname AS schema, c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind::text = ANY($1::text[]) AND ${USER_SCHEMA}
        AND pg_get_userbyid(c.relowner) <> $2
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
      ORDER BY n.nspname, c.relname`,
    [kinds, role],
  )
  return [...rows]
}

/** Schemas it does not own. PostgreSQL 15+ creates `public` owned by pg_database_owner, which follows the database owner: right as it is. */
async function foreignSchemas(db: postgres.Sql, role: string): Promise<OwnedRow[]> {
  const rows = await db.unsafe<OwnedRow[]>(
    `SELECT 'n' AS kind, n.nspname AS schema, n.nspname AS name FROM pg_namespace n
      WHERE ${USER_SCHEMA} AND pg_get_userbyid(n.nspowner) NOT IN ($1, 'pg_database_owner')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_namespace'::regclass AND d.objid = n.oid AND d.deptype = 'e')
      ORDER BY n.nspname`,
    [role],
  )
  return [...rows]
}

/** The ALTER form per relkind: a fixed whitelist, so the word spliced into the DDL is never data. */
const ALTER_FOR: Record<string, string> = { r: 'TABLE', p: 'TABLE', f: 'FOREIGN TABLE', v: 'VIEW', m: 'MATERIALIZED VIEW', S: 'SEQUENCE' }

export interface EnsureOpenFgaReport { mode: EnsureMode; role: string; database: string; created: string[]; aligned: string[] }

/**
 * Brings OpenFGA's role to: exists, LOGIN and nothing else, owner of its database and of every object in it. `connect` opens an
 * admin connection to another database on the same server (objects can only be read and re-owned from inside their database).
 * The caller builds it from DATABASE_ADMIN_URL. Present-and-right issues no statement, and an existing role's password is never
 * touched.
 *
 * Re-owning what is there is also what makes a restore safe: `pg_restore --no-owner` leaves every object owned by whoever ran
 * the restore, and the next run of the migration runner hands them back to OpenFGA's role.
 */
export async function ensureOpenFgaRole(
  sql: postgres.Sql,
  connect: (database: string) => postgres.Sql,
  fga: RoleUrl,
  log: (m: string) => void = () => {},
): Promise<EnsureOpenFgaReport> {
  const { principal, mode } = await assertAdminPrincipal(sql)
  const role = fga.user
  const report: EnsureOpenFgaReport = { mode, role, database: fga.database, created: [], aligned: [] }
  const declaredAt = 'for a Postgres operator, the role and database lists in its cluster manifest'

  // 1. The role.
  for (let attempt = 0; ; attempt++) {
    const existing = await readRole(sql, role)
    if (!existing) {
      if (mode === 'verify') {
        throw new EnsureRolesRefusal(
          `ensure-roles: OpenFGA's role "${role}" does not exist, and "${principal.name}" is not a superuser, so this runner does not create roles. `
          + `Create it where roles are declared (${declaredAt}): CREATE ROLE ${role} WITH LOGIN PASSWORD '…' ${FGA_ATTRS}.`,
        )
      }
      const [{ ddl }] = await sql<{ ddl: string }[]>`
        SELECT format('CREATE ROLE %I WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT', ${role}::text, ${fga.password}::text) AS ddl`
      try {
        await sql.unsafe(ddl)
        report.created.push(role)
        log(`ensure-roles: created role ${role} (OpenFGA)`)
      } catch (e) {
        if (isRoleExists(e) && attempt < 3) continue
        throw e
      }
      break
    }
    const wrong = drift(existing)
    if (wrong.length > 0) {
      if (mode === 'verify') {
        throw new EnsureRolesRefusal(
          `ensure-roles: OpenFGA's role "${role}" has attributes it must not have (${wrong.join(', ')}), and "${principal.name}" is not a superuser, `
          + `so this runner does not alter roles. Fix it where it is declared (${declaredAt}).`,
        )
      }
      if (existing.oid === BOOTSTRAP_OID) {
        throw new EnsureRolesRefusal(
          `ensure-roles: OPENFGA_DATASTORE_URI connects as "${role}", this cluster's bootstrap superuser, which PostgreSQL will not demote. `
          + `Point the URI at a role of its own ("${OPENFGA_ROLE}"); this runner creates it.`,
        )
      }
      const [{ ddl }] = await sql<{ ddl: string }[]>`
        SELECT format('ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT', ${role}::text) AS ddl`
      await sql.unsafe(ddl)
      report.aligned.push(role)
      log(`ensure-roles: aligned role ${role} (was ${wrong.join(', ')})`)
    }
    break
  }

  // 2. Its database, owned by it.
  const ownerOf = async () => (await sql<{ owner: string }[]>`SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = ${fga.database}`)[0]?.owner
  if ((await ownerOf()) === undefined) {
    if (mode === 'verify') {
      throw new EnsureRolesRefusal(`ensure-roles: OpenFGA's database "${fga.database}" does not exist. Declare it, owned by "${role}" (${declaredAt}).`)
    }
    const [{ ddl }] = await sql<{ ddl: string }[]>`SELECT format('CREATE DATABASE %I OWNER %I', ${fga.database}::text, ${role}::text) AS ddl`
    try {
      await sql.unsafe(ddl)
      report.created.push(`database ${fga.database}`)
      log(`ensure-roles: created database ${fga.database} owned by ${role}`)
    } catch (e) {
      if ((e as { code?: string })?.code !== '42P04') throw e // created by someone else meanwhile: the owner check below decides
    }
  }
  const owner = await ownerOf()
  if (owner !== undefined && owner !== role) {
    if (mode === 'verify') {
      throw new EnsureRolesRefusal(
        `ensure-roles: OpenFGA's database "${fga.database}" is owned by "${owner}", not by "${role}". Fix the owner where the database is declared (${declaredAt}).`,
      )
    }
    const [{ ddl }] = await sql<{ ddl: string }[]>`SELECT format('ALTER DATABASE %I OWNER TO %I', ${fga.database}::text, ${role}::text) AS ddl`
    await sql.unsafe(ddl)
    report.aligned.push(`database ${fga.database}`)
    log(`ensure-roles: database ${fga.database} now owned by ${role} (was ${owner})`)
  }

  // 3. Everything inside it. Tables before sequences: re-owning a table carries the sequences its columns own, and ALTER SEQUENCE
  // refuses those.
  const db = connect(fga.database)
  try {
    const pending = [...await foreignSchemas(db, role), ...await foreignRelations(db, role, Object.keys(ALTER_FOR))]
    if (pending.length === 0) return report
    if (mode === 'verify') {
      const names = pending.slice(0, 5).map((r) => r.kind === 'n' ? `schema ${r.name}` : `${r.schema}.${r.name}`)
      throw new EnsureRolesRefusal(
        `ensure-roles: ${pending.length} object(s) in OpenFGA's database "${fga.database}" are not owned by "${role}" (${names.join(', ')}${pending.length > 5 ? ', …' : ''}). `
        + `Re-own them as a superuser (ALTER … OWNER TO ${role}).`,
      )
    }
    for (const s of await foreignSchemas(db, role)) {
      const [{ ddl }] = await db<{ ddl: string }[]>`SELECT format('ALTER SCHEMA %I OWNER TO %I', ${s.name}::text, ${role}::text) AS ddl`
      await db.unsafe(ddl)
    }
    for (const kinds of [['r', 'p', 'f', 'v', 'm'], ['S']]) {
      for (const r of await foreignRelations(db, role, kinds)) {
        const [{ ddl }] = await db<{ ddl: string }[]>`
          SELECT format('ALTER %s %I.%I OWNER TO %I', ${ALTER_FOR[r.kind]!}::text, ${r.schema}::text, ${r.name}::text, ${role}::text) AS ddl`
        await db.unsafe(ddl)
      }
    }
    report.aligned.push(`${pending.length} object(s) in ${fga.database}`)
    log(`ensure-roles: re-owned ${pending.length} object(s) in ${fga.database} to ${role}`)
  } finally {
    await db.end({ timeout: 1 })
  }
  return report
}
