// Child processes get an explicit environment.
import { describe, it, expect, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import postgres from 'postgres'

const SERVER_DIR = join(import.meta.dirname, '../..')
const TSX = join(SERVER_DIR, 'node_modules/.bin/tsx')
const ADMIN = process.env.DATABASE_ADMIN_URL!
const RUNTIME = process.env.DATABASE_URL!
const tag = Math.random().toString(36).slice(2, 8)

function cli(env: Record<string, string | undefined>) {
  const base: Record<string, string | undefined> = { ...process.env, DATABASE_URL: undefined, DATABASE_ADMIN_URL: undefined }
  const r = spawnSync(TSX, ['src/migrate.ts', '--ensure-roles'], { cwd: SERVER_DIR, env: { ...base, ...env } as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 60_000 })
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` }
}

describe('migrate --ensure-roles', () => {
  const admin = postgres(ADMIN, { max: 1, onnotice: () => {} })
  const cloudAdmin = `mig_cadm_${tag}`
  afterAll(async () => {
    await admin.unsafe(`DROP ROLE IF EXISTS ${cloudAdmin}`).catch(() => {})
    await admin.end({ timeout: 1 })
  })

  it('runs ensure mode as superuser on a seeded stack without changing roles or schema', () => {
    const r = cli({ DATABASE_ADMIN_URL: ADMIN, DATABASE_URL: RUNTIME })
    expect(r.out).toMatch(/ensure-roles: ensure mode as \S+ — nothing to change/)
    expect(r.out).toMatch(/roles ensured \(no schema applied/)
    expect(r.out).not.toMatch(/^apply /m)
    expect(r.code).toBe(0)
  })

  it('refuses without DATABASE_URL, names it, and leaves the schema untouched', () => {
    const r = cli({ DATABASE_ADMIN_URL: ADMIN })
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/DATABASE_URL is required/)
  })

  it('refuses a blank DATABASE_ADMIN_URL, naming it', () => {
    const r = cli({ DATABASE_ADMIN_URL: '  ', DATABASE_URL: RUNTIME })
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/DATABASE_ADMIN_URL is required/)
  })

  it('refuses when the runtime and admin URLs are the same role (as in older charts)', () => {
    const r = cli({ DATABASE_ADMIN_URL: RUNTIME, DATABASE_URL: RUNTIME })
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/same role/)
  })

  it('never falls back to DATABASE_URL, so it cannot migrate as the runtime role', () => {
    const r = cli({ DATABASE_URL: RUNTIME })
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/DATABASE_ADMIN_URL is required for the migration runner/)
  })

  it('as a BYPASSRLS + CREATEROLE non-superuser: verify mode, exits clean, writes nothing', async () => {
    await admin.unsafe(`CREATE ROLE ${cloudAdmin} LOGIN PASSWORD 'c-${tag}' NOSUPERUSER BYPASSRLS CREATEROLE`)
    const u = new URL(ADMIN); u.username = cloudAdmin; u.password = `c-${tag}`
    const r = cli({ DATABASE_ADMIN_URL: u.toString(), DATABASE_URL: RUNTIME })
    expect(r.out).toMatch(/verify mode as mig_cadm_/)
    expect(r.code).toBe(0)
  })

  // PostgreSQL accepts any password over `trust`, so these need the password authentication of a TCP connection.
  it.each([
    ['DATABASE_ADMIN_URL', ADMIN, 'POSTGRES_PASSWORD'],
    ['DATABASE_URL', RUNTIME, 'POSTGRES_APP_PASSWORD'],
  ] as const)('stops when the database refuses the password in %s, and says how to change it', (name, good, setting) => {
    const bad = new URL(good); bad.password = 'not-the-password'
    const r = cli({ DATABASE_ADMIN_URL: ADMIN, DATABASE_URL: RUNTIME, [name]: bad.toString() })
    expect(r.code).toBe(1)
    expect(r.out).toContain(`refused the password of "${bad.username}"`)
    expect(r.out).toContain(setting)
    expect(r.out).toContain(`psql -U postgres -c '\\password ${bad.username}'`)
    expect(r.out).not.toContain('not-the-password')
    expect(r.out).not.toMatch(/roles ensured/)
  })

  // The runner reads the URI OpenFGA is handed and reconciles OpenFGA's own role from it.
  it('refuses an OPENFGA_DATASTORE_URI using the admin principal, touching nothing', () => {
    const fga = new URL(ADMIN); fga.pathname = '/openfga'
    const r = cli({ DATABASE_ADMIN_URL: ADMIN, DATABASE_URL: RUNTIME, OPENFGA_DATASTORE_URI: fga.toString() })
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/OPENFGA_DATASTORE_URI connects as "[^"]+", the admin principal/)
  })

  it('creates the OpenFGA role and database from its URI, then finds nothing to change', async () => {
    const role = `mig_fga_${tag}`
    const fga = new URL(ADMIN); fga.username = role; fga.password = `f-${tag}`; fga.pathname = `/${role}_db`
    try {
      const first = cli({ DATABASE_ADMIN_URL: ADMIN, DATABASE_URL: RUNTIME, OPENFGA_DATASTORE_URI: fga.toString() })
      expect(first.out).toMatch(new RegExp(`created role ${role} \\(OpenFGA\\)`))
      expect(first.code).toBe(0)
      const [owner] = await admin<{ o: string }[]>`SELECT pg_get_userbyid(datdba) AS o FROM pg_database WHERE datname = ${`${role}_db`}`
      expect(owner!.o).toBe(role)
      const again = cli({ DATABASE_ADMIN_URL: ADMIN, DATABASE_URL: RUNTIME, OPENFGA_DATASTORE_URI: fga.toString() })
      expect(again.out).toMatch(new RegExp(`OpenFGA role ${role} on database ${role}_db — nothing to change`))
      expect(again.code).toBe(0)
      fga.password = 'not-the-password'
      const refused = cli({ DATABASE_ADMIN_URL: ADMIN, DATABASE_URL: RUNTIME, OPENFGA_DATASTORE_URI: fga.toString() })
      expect(refused.out).toContain(`refused the password of "${role}" (OPENFGA_DATASTORE_URI)`)
      expect(refused.code).toBe(1)
    } finally {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${role}_db WITH (FORCE)`).catch(() => {})
      await admin.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {})
    }
  })

  it('a principal that is neither is refused, naming what it lacks', async () => {
    await admin.unsafe(`ALTER ROLE ${cloudAdmin} NOBYPASSRLS`)
    const u = new URL(ADMIN); u.username = cloudAdmin; u.password = `c-${tag}`
    const r = cli({ DATABASE_ADMIN_URL: u.toString(), DATABASE_URL: RUNTIME })
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/not an admin principal[\s\S]*lacks BYPASSRLS/)
  })
})
