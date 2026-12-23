import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { checkOpenFgaUrl, ensureOpenFgaRole, EnsureRolesRefusal, type RoleUrl } from '../db/ensure-roles.js'

const ADMIN_URL = process.env.DATABASE_ADMIN_URL!
const tag = Math.random().toString(36).slice(2, 8)
const FGA = `fga_${tag}`
const FGA_PW = `pw'"\\ ${tag}`
const FGA_DB = `fga_db_${tag}`
const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {} })
const opened: postgres.Sql[] = []
const rolesToDrop: string[] = [FGA]
const dbsToDrop: string[] = [FGA_DB]

function urlFor(user: string, password: string, database?: string): string {
  const u = new URL(ADMIN_URL)
  u.username = encodeURIComponent(user)
  u.password = encodeURIComponent(password)
  if (database) u.pathname = `/${database}`
  return u.toString()
}
function open(url: string): postgres.Sql {
  const s = postgres(url, { max: 1, onnotice: () => {}, connect_timeout: 10 })
  opened.push(s)
  return s
}
const adminOn = (database: string) => {
  const u = new URL(ADMIN_URL)
  u.pathname = `/${database}`
  return postgres(u.toString(), { max: 1, onnotice: () => {} })
}

function recorder(real: postgres.Sql, log: string[] = []) {
  const sql = new Proxy(real, {
    apply(target, thisArg, args) {
      const first = args[0]
      log.push(Array.isArray(first) ? (first as string[]).join('$') : String(first))
      return Reflect.apply(target, thisArg, args)
    },
    get(target, prop) {
      if (prop === 'unsafe') return (q: string, ...rest: unknown[]) => { log.push(q); return (target.unsafe as (...a: unknown[]) => unknown)(q, ...rest) }
      const v = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    },
  }) as postgres.Sql
  return sql
}
/** The runner's admin connection and every per-database connection it opens, all recorded into one log. */
function recorded() {
  const log: string[] = []
  return {
    sql: recorder(admin, log),
    connect: (db: string) => recorder(adminOn(db), log),
    writes: () => log.filter((q) => /^\s*(CREATE|ALTER|GRANT|DROP|REASSIGN)\b/i.test(q)),
  }
}

const adminParts = new URL(ADMIN_URL)
const fgaUrl = (over: Partial<RoleUrl> = {}): RoleUrl => ({
  user: FGA, password: FGA_PW, host: adminParts.hostname, port: adminParts.port || '5432', database: FGA_DB, ...over,
})

async function attrs(name: string) {
  const [r] = await admin<{ rolcanlogin: boolean; rolsuper: boolean; rolcreatedb: boolean; rolcreaterole: boolean; rolbypassrls: boolean; rolinherit: boolean }[]>`
    SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = ${name}`
  return r
}
const RIGHT = { rolcanlogin: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolbypassrls: false, rolinherit: false }
const dbOwner = async (db: string) => (await admin<{ o: string }[]>`SELECT pg_get_userbyid(datdba) AS o FROM pg_database WHERE datname = ${db}`)[0]?.o
async function foreignInside(db: string, role: string): Promise<string[]> {
  const s = adminOn(db)
  try {
    const rows = await s<{ n: string }[]>`
      SELECT c.relname AS n FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
       WHERE ns.nspname = 'public' AND c.relkind IN ('r', 'S', 'v') AND pg_get_userbyid(c.relowner) <> ${role} ORDER BY 1`
    return rows.map((r) => r.n)
  } finally { await s.end({ timeout: 1 }) }
}

beforeAll(async () => {
  const [me] = await admin<{ rolsuper: boolean }[]>`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`
  expect(me!.rolsuper, 'DATABASE_ADMIN_URL must be a superuser for these tests').toBe(true)
})

afterAll(async () => {
  for (const s of opened) await s.end({ timeout: 1 }).catch(() => {})
  for (const d of dbsToDrop) await admin.unsafe(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`).catch(() => {})
  for (const r of rolesToDrop) {
    await admin.unsafe(`DROP OWNED BY ${r}`).catch(() => {})
    await admin.unsafe(`DROP ROLE IF EXISTS ${r}`).catch(() => {})
  }
  await admin.end({ timeout: 1 })
})

describe('which OpenFGA URIs the runner accepts (from the URLs alone)', () => {
  const adm: RoleUrl = { user: 'postgres', password: 'x', host: 'postgres', port: '5432', database: 'app' }
  const run: RoleUrl = { user: 'app', password: 'y', host: 'postgres', port: '5432', database: 'app' }
  const check = (uri?: string) => checkOpenFgaUrl({ OPENFGA_DATASTORE_URI: uri }, adm, run)

  it('has nothing to reconcile when unset or blank', () => {
    expect(check(undefined)).toEqual({ kind: 'absent' })
    expect(check('  ')).toEqual({ kind: 'absent' })
  })

  it('reconciles a dedicated role on the same server', () => {
    expect(check('postgres://openfga:s3cret@postgres:5432/openfga?sslmode=disable')).toMatchObject({ kind: 'here', fga: { user: 'openfga', password: 's3cret', database: 'openfga' } })
  })

  it('reports a datastore on another server and never touches it', () => {
    expect(check('postgres://openfga:s@fga-db.example:5432/openfga')).toMatchObject({ kind: 'elsewhere' })
  })

  it('refuses OpenFGA connecting as the admin principal', () => {
    expect(() => check('postgres://postgres:x@postgres:5432/openfga')).toThrow(/the admin principal/)
  })

  it('refuses OpenFGA connecting as the runtime role', () => {
    expect(() => check('postgres://app:y@postgres:5432/openfga')).toThrow(/runtime role/)
  })

  it('refuses OpenFGA pointed at the application\'s database', () => {
    expect(() => check('postgres://openfga:z@postgres:5432/app')).toThrow(/application's database/)
  })

  it('refuses a URI with no role or no database', () => {
    expect(() => check('postgres://postgres:5432/openfga')).toThrow(EnsureRolesRefusal)
    expect(() => check('postgres://openfga:z@postgres:5432/')).toThrow(EnsureRolesRefusal)
  })
})

describe('OpenFGA role, ensure mode (a superuser)', () => {
  it('a fresh server gets a restricted role owning its database, able to run DDL', async () => {
    const r = await ensureOpenFgaRole(admin, adminOn, fgaUrl())
    expect(r).toMatchObject({ mode: 'ensure', role: FGA, created: [FGA, `database ${FGA_DB}`] })
    expect(await attrs(FGA)).toEqual(RIGHT)
    expect(await dbOwner(FGA_DB)).toBe(FGA)
    // As `openfga migrate` does: create tables as itself (also checks password quoting).
    const as = open(urlFor(FGA, FGA_PW, FGA_DB))
    await as.unsafe('CREATE TABLE probe (id serial PRIMARY KEY, v text)')
    await as.unsafe('INSERT INTO probe (v) VALUES (\'ok\')')
    expect((await as<{ n: number }[]>`SELECT count(*)::int AS n FROM probe`)[0]!.n).toBe(1)
  })

  it('a correct setup issues no writes and keeps the existing password', async () => {
    await admin.unsafe(`ALTER ROLE ${FGA} PASSWORD 'rotated-${tag}'`)
    const rec = recorded()
    const r = await ensureOpenFgaRole(rec.sql, rec.connect, fgaUrl())
    expect(r).toMatchObject({ created: [], aligned: [] })
    expect(rec.writes()).toEqual([])
    const as = open(urlFor(FGA, `rotated-${tag}`, FGA_DB))
    expect((await as<{ u: string }[]>`SELECT current_user AS u`)[0]!.u).toBe(FGA)
  })

  it('an existing superuser-owned database and its tables are re-owned', async () => {
    // OpenFGA previously ran as the superuser, so everything in its database belongs to it.
    await admin.unsafe(`ALTER DATABASE ${FGA_DB} OWNER TO current_user`)
    const s = adminOn(FGA_DB)
    try {
      await s.unsafe('CREATE TABLE tuple (id bigserial PRIMARY KEY, object text)')
      await s.unsafe('CREATE SEQUENCE free_standing')
      await s.unsafe('CREATE VIEW tuple_view AS SELECT object FROM tuple')
      await s.unsafe('ALTER TABLE probe OWNER TO current_user')
    } finally { await s.end({ timeout: 1 }) }
    expect(await foreignInside(FGA_DB, FGA)).toEqual(['free_standing', 'probe', 'probe_id_seq', 'tuple', 'tuple_id_seq', 'tuple_view'])

    const r = await ensureOpenFgaRole(admin, adminOn, fgaUrl())
    expect(r.aligned).toEqual([`database ${FGA_DB}`, '6 object(s) in ' + FGA_DB])
    expect(await dbOwner(FGA_DB)).toBe(FGA)
    expect(await foreignInside(FGA_DB, FGA)).toEqual([])
    // the role can now write what the superuser wrote
    const as = open(urlFor(FGA, `rotated-${tag}`, FGA_DB))
    await as.unsafe('INSERT INTO tuple (object) VALUES (\'doc:1\')')
    // a second run has nothing to do
    const rec = recorded()
    await ensureOpenFgaRole(rec.sql, rec.connect, fgaUrl())
    expect(rec.writes()).toEqual([])
  })

  it('OpenFGA\'s role cannot read the application\'s tables', async () => {
    const appDb = decodeURIComponent(adminParts.pathname.replace(/^\//, ''))
    await admin.unsafe(`CREATE TABLE fga_probe_${tag} (secret text)`)
    try {
      await admin.unsafe(`INSERT INTO fga_probe_${tag} VALUES ('tenant data')`)
      const as = open(urlFor(FGA, `rotated-${tag}`, appDb))
      await expect(as.unsafe(`SELECT secret FROM fga_probe_${tag}`)).rejects.toMatchObject({ code: '42501' })
    } finally {
      await admin.unsafe(`DROP TABLE fga_probe_${tag}`)
    }
  })

  it('a drifted role (CREATEDB, INHERIT) is aligned back', async () => {
    await admin.unsafe(`ALTER ROLE ${FGA} CREATEDB INHERIT`)
    const r = await ensureOpenFgaRole(admin, adminOn, fgaUrl())
    expect(r.aligned).toEqual([FGA])
    expect(await attrs(FGA)).toEqual(RIGHT)
  })

  it('refuses the bootstrap superuser as OpenFGA\'s role rather than leave it in place', async () => {
    const [boot] = await admin<{ n: string }[]>`SELECT rolname AS n FROM pg_roles WHERE oid = 10`
    await expect(ensureOpenFgaRole(admin, adminOn, fgaUrl({ user: boot!.n, password: 'unused' }))).rejects.toThrow(/bootstrap superuser/)
  })
})

describe('OpenFGA role, verify mode (BYPASSRLS + CREATEROLE non-superuser)', () => {
  const cloudAdmin = `fga_cadm_${tag}`
  let cloud: postgres.Sql
  beforeAll(async () => {
    await admin.unsafe(`CREATE ROLE ${cloudAdmin} LOGIN PASSWORD 'c-${tag}' NOSUPERUSER BYPASSRLS CREATEROLE`)
    rolesToDrop.push(cloudAdmin)
    cloud = open(urlFor(cloudAdmin, `c-${tag}`))
  })
  const cloudOn = (db: string) => postgres(urlFor(cloudAdmin, `c-${tag}`, db), { max: 1, onnotice: () => {} })

  it('passes and writes nothing when already as declared', async () => {
    const log: string[] = []
    const r = await ensureOpenFgaRole(recorder(cloud, log), (db) => recorder(cloudOn(db), log), fgaUrl())
    expect(r.mode).toBe('verify')
    expect(log.filter((q) => /^\s*(CREATE|ALTER|GRANT|DROP)\b/i.test(q))).toEqual([])
  })

  it('a database owned by someone else is refused, naming the owner and where to fix it', async () => {
    await admin.unsafe(`ALTER DATABASE ${FGA_DB} OWNER TO ${cloudAdmin}`)
    try {
      await expect(ensureOpenFgaRole(cloud, cloudOn, fgaUrl())).rejects.toThrow(new RegExp(`owned by "${cloudAdmin}"[\\s\\S]*the role and database lists in its cluster manifest`))
    } finally { await admin.unsafe(`ALTER DATABASE ${FGA_DB} OWNER TO ${FGA}`) }
  })

  it('a table owned by someone else is refused, naming it', async () => {
    const s = adminOn(FGA_DB)
    try {
      await s.unsafe('CREATE TABLE stray (id int)')
      await expect(ensureOpenFgaRole(cloud, cloudOn, fgaUrl())).rejects.toThrow(/1 object\(s\)[\s\S]*public\.stray/)
      await s.unsafe('DROP TABLE stray')
    } finally { await s.end({ timeout: 1 }) }
  })

  it('a missing role is refused, never created', async () => {
    const ghost = `fga_ghost_${tag}`
    await expect(ensureOpenFgaRole(cloud, cloudOn, fgaUrl({ user: ghost }))).rejects.toThrow(/does not exist[\s\S]*the role and database lists in its cluster manifest/)
    expect(await attrs(ghost)).toBeUndefined()
  })
})
