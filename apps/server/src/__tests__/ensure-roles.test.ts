import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { assertAdminPrincipal, checkRoleUrls, ensureRoles, EnsureRolesRefusal } from '../db/ensure-roles.js'

const ADMIN_URL = process.env.DATABASE_ADMIN_URL!
const tag = Math.random().toString(36).slice(2, 8)
const APP = `ens_app_${tag}`
const RO = `ens_ro_${tag}`
const APP_PW = `pw'"\\ ${tag}`
const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {} })
const opened: postgres.Sql[] = []
const rolesToDrop: string[] = []

function urlAs(user: string, password: string): string {
  const u = new URL(ADMIN_URL)
  u.username = encodeURIComponent(user)
  u.password = encodeURIComponent(password)
  return u.toString()
}
function connectAs(user: string, password: string): postgres.Sql {
  const s = postgres(urlAs(user, password), { max: 1, onnotice: () => {}, connect_timeout: 10 })
  opened.push(s)
  return s
}

// Records every statement without changing it.
function recorder(real: postgres.Sql) {
  const log: string[] = []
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
  return { sql, log, writes: () => log.filter((q) => /^\s*(CREATE|ALTER|GRANT|DROP)\b/i.test(q)) }
}

// A scripted connection for branches a real cluster cannot produce (42710 race, 42501).
function scripted(handler: (q: string) => unknown) {
  const f = ((strings: TemplateStringsArray) => Promise.resolve().then(() => handler(strings.join('?')))) as unknown as postgres.Sql & { unsafe: unknown }
  ;(f as unknown as { unsafe: (q: string) => Promise<unknown> }).unsafe = (q: string) => Promise.resolve().then(() => handler(q))
  return f as postgres.Sql
}

async function mkAdmin(name: string, attrs: string): Promise<postgres.Sql> {
  await admin.unsafe(`CREATE ROLE ${name} LOGIN PASSWORD 'adm-${tag}' ${attrs}`)
  rolesToDrop.push(name)
  return connectAs(name, `adm-${tag}`)
}

async function attrs(name: string) {
  const [r] = await admin<{ rolcanlogin: boolean; rolsuper: boolean; rolcreatedb: boolean; rolcreaterole: boolean; rolbypassrls: boolean; rolinherit: boolean }[]>`
    SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = ${name}`
  return r
}
const RIGHT = { rolcanlogin: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolbypassrls: false, rolinherit: false }

async function dropRole(name: string) {
  await admin.unsafe(`DROP OWNED BY ${name}`).catch(() => {})
  await admin.unsafe(`DROP ROLE IF EXISTS ${name}`).catch(() => {})
}

beforeAll(async () => {
  const [me] = await admin<{ rolsuper: boolean }[]>`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`
  expect(me!.rolsuper, 'the test stack\'s DATABASE_ADMIN_URL must be a superuser').toBe(true)
})

afterAll(async () => {
  for (const s of opened) await s.end({ timeout: 1 }).catch(() => {})
  for (const n of [APP, RO, ...rolesToDrop]) await dropRole(n)
  await admin.end({ timeout: 1 })
})

describe('the admin principal is a superuser, or BYPASSRLS + CREATEROLE', () => {
  it('a superuser passes and runs in ensure mode', async () => {
    const r = await assertAdminPrincipal(admin)
    expect(r.mode).toBe('ensure')
    expect(r.principal.superuser).toBe(true)
  })

  it('BYPASSRLS + CREATEROLE without superuser passes and runs in verify mode', async () => {
    const s = await mkAdmin(`ens_adm_ok_${tag}`, 'NOSUPERUSER BYPASSRLS CREATEROLE')
    const r = await assertAdminPrincipal(s)
    expect(r.mode).toBe('verify')
    expect(r.principal).toMatchObject({ superuser: false, bypassRls: true, createRole: true })
  })

  it('BYPASSRLS alone is refused, naming CREATEROLE', async () => {
    const s = await mkAdmin(`ens_adm_byp_${tag}`, 'NOSUPERUSER BYPASSRLS NOCREATEROLE')
    await expect(assertAdminPrincipal(s)).rejects.toThrow(/lacks CREATEROLE\b/)
  })

  it('CREATEROLE alone is refused, naming BYPASSRLS', async () => {
    const s = await mkAdmin(`ens_adm_cr_${tag}`, 'NOSUPERUSER NOBYPASSRLS CREATEROLE')
    await expect(assertAdminPrincipal(s)).rejects.toThrow(/lacks BYPASSRLS\b/)
  })

  it('neither is refused, naming both', async () => {
    const s = await mkAdmin(`ens_adm_none_${tag}`, 'NOSUPERUSER NOBYPASSRLS NOCREATEROLE')
    await expect(assertAdminPrincipal(s)).rejects.toThrow(/lacks BYPASSRLS and CREATEROLE/)
  })
})

describe('role runner, ensure mode (a superuser)', () => {
  const opts = { runtimeRole: APP, operatorRole: RO }

  it('creates the missing role with exactly the required attributes, and the password can log in', async () => {
    const rec = recorder(admin)
    const report = await ensureRoles(rec.sql, { user: APP, password: APP_PW }, () => {}, opts)
    expect(report).toMatchObject({ mode: 'ensure', created: [APP, RO], aligned: [] })
    expect(await attrs(APP)).toEqual(RIGHT)
    // The group role: NOLOGIN, NOBYPASSRLS (migration 074's shape)
    expect(await attrs(RO)).toMatchObject({ rolcanlogin: false, rolbypassrls: false, rolsuper: false })
    const as = connectAs(APP, APP_PW)
    const [row] = await as<{ u: string }[]>`SELECT current_user AS u`
    expect(row!.u).toBe(APP)
    const [usage] = await admin<{ ok: boolean }[]>`SELECT has_schema_privilege(${APP}::text, 'public', 'USAGE') AS ok`
    expect(usage!.ok).toBe(true)
  })

  it('writes nothing for a role that is already right, password included', async () => {
    await admin.unsafe(`ALTER ROLE ${APP} PASSWORD 'rotated-elsewhere-${tag}'`)
    const rec = recorder(admin)
    const report = await ensureRoles(rec.sql, { user: APP, password: APP_PW }, () => {}, opts)
    expect(report).toMatchObject({ created: [], aligned: [] })
    expect(rec.log.length).toBeGreaterThan(0) // it read the roles
    expect(rec.writes(), 'present-and-right must issue nothing').toEqual([])
    const as = connectAs(APP, `rotated-elsewhere-${tag}`) // the password it was rotated to still works
    await expect(as`SELECT 1`).resolves.toBeDefined()
  })

  it('a role with drifted attributes is aligned', async () => {
    await admin.unsafe(`ALTER ROLE ${APP} CREATEDB BYPASSRLS INHERIT`)
    const report = await ensureRoles(admin, { user: APP, password: APP_PW }, () => {}, opts)
    expect(report.aligned).toEqual([APP])
    expect(await attrs(APP)).toEqual(RIGHT)
  })

  it('a missing operator_ro is created and a present one is untouched', async () => {
    await admin.unsafe(`DROP ROLE ${RO}`)
    const r1 = await ensureRoles(admin, { user: APP, password: APP_PW }, () => {}, opts)
    expect(r1.created).toEqual([RO])
    const rec = recorder(admin)
    await ensureRoles(rec.sql, { user: APP, password: APP_PW }, () => {}, opts)
    expect(rec.writes()).toEqual([])
  })

  it('the bootstrap superuser cannot be demoted: refused with a pointer to the runbook', async () => {
    const [b] = await admin<{ oid: number }[]>`SELECT oid::int AS oid FROM pg_roles WHERE rolname = 'postgres'`
    expect(b!.oid, 'the stack\'s bootstrap role is oid 10').toBe(10)
    await expect(ensureRoles(admin, { user: 'postgres', password: 'x' }, () => {}, { runtimeRole: 'postgres', operatorRole: RO }))
      .rejects.toThrow(/bootstrap superuser[\s\S]*POSTGRES_USER=postgres[\s\S]*restore the data/)
  })

  it('a URL that names another role than the runtime role is refused', async () => {
    await expect(ensureRoles(admin, { user: 'someone_else', password: 'x' }, () => {}, opts)).rejects.toThrow(/runtime role is/)
  })

  it('two runners racing on an absent role both finish, and the role exists once', async () => {
    const name = `ens_race_${tag}`
    rolesToDrop.push(name)
    const a = postgres(ADMIN_URL, { max: 1, onnotice: () => {} }), b = postgres(ADMIN_URL, { max: 1, onnotice: () => {} })
    opened.push(a, b)
    const o = { runtimeRole: name, operatorRole: RO }
    const results = await Promise.all([ensureRoles(a, { user: name, password: 'p' }, () => {}, o), ensureRoles(b, { user: name, password: 'p' }, () => {}, o)])
    expect(results.map((r) => r.created.includes(name)).filter(Boolean).length).toBeLessThanOrEqual(2)
    const [n] = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ${name}`
    expect(n!.n).toBe(1)
  })

  it.each(['42710', '23505'])('the runner re-reads when %s shows the role appeared before CREATE', async (code) => {
    let reads = 0
    const fake = scripted((q) => {
      if (/FROM pg_roles WHERE rolname = current_user/.test(q)) return [{ name: 'admin', rolsuper: true, rolbypassrls: true, rolcreaterole: true }]
      if (/FROM pg_roles WHERE rolname =/.test(q) && /rolcanlogin/.test(q)) return ++reads === 1 ? [] : [{ oid: 99999, ...RIGHT }]
      if (/^\s*SELECT format/.test(q)) return [{ ddl: 'CREATE ROLE x' }]
      if (/^\s*CREATE ROLE x/.test(q)) throw Object.assign(new Error('duplicate'), { code })
      if (/has_schema_privilege/.test(q)) return [{ usage: true }]
      if (/EXISTS \(SELECT 1 FROM pg_roles/.test(q)) return [{ present: true }]
      throw new Error(`unexpected: ${q}`)
    })
    const report = await ensureRoles(fake, { user: 'app', password: 'p' })
    expect(reads).toBe(2)
    expect(report.created).toEqual([])
  })

  it('a 42501 on the ALTER is a named refusal, not a bare "permission denied"', async () => {
    const fake = scripted((q) => {
      if (/FROM pg_roles WHERE rolname = current_user/.test(q)) return [{ name: 'admin', rolsuper: true, rolbypassrls: true, rolcreaterole: true }]
      if (/rolcanlogin/.test(q)) return [{ oid: 99999, ...RIGHT, rolbypassrls: true }]
      if (/^\s*ALTER ROLE/.test(q)) throw Object.assign(new Error('permission denied to alter role'), { code: '42501' })
      throw new Error(`unexpected: ${q}`)
    })
    const err = await ensureRoles(fake, { user: 'app', password: 'p' }).catch((e) => e)
    expect(err).toBeInstanceOf(EnsureRolesRefusal)
    expect(err.message).toMatch(/cannot alter the role "app".*BYPASSRLS.*managed elsewhere.*the role list in its cluster manifest/)
  })
})

describe('role runner, verify mode (non-superuser admin): reads and refuses, never writes', () => {
  const opts = { runtimeRole: `ens_vapp_${tag}`, operatorRole: `ens_vro_${tag}` }
  let cloudAdmin: postgres.Sql

  beforeAll(async () => {
    cloudAdmin = await mkAdmin(`ens_cadm_${tag}`, 'NOSUPERUSER BYPASSRLS CREATEROLE')
    rolesToDrop.push(opts.runtimeRole, opts.operatorRole)
  })

  it('an absent runtime role is refused, naming the CREATE ROLE, and nothing is created', async () => {
    await expect(ensureRoles(cloudAdmin, { user: opts.runtimeRole, password: 'p' }, () => {}, opts))
      .rejects.toThrow(/does not exist[\s\S]*not a superuser[\s\S]*the role list in its cluster manifest[\s\S]*CREATE ROLE/)
    expect(await attrs(opts.runtimeRole)).toBeUndefined()
    expect(await attrs(opts.operatorRole)).toBeUndefined()
  })

  it('passes a correct role with reads only, without creating operator_ro', async () => {
    await admin.unsafe(`CREATE ROLE ${opts.runtimeRole} LOGIN PASSWORD 'v' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT`)
    const rec = recorder(cloudAdmin)
    const report = await ensureRoles(rec.sql, { user: opts.runtimeRole, password: 'p' }, () => {}, opts)
    expect(report).toMatchObject({ mode: 'verify', created: [], aligned: [] })
    expect(rec.writes(), 'verify mode issues no CREATE, ALTER or GRANT').toEqual([])
    expect(rec.log.every((q) => /^\s*SELECT/i.test(q))).toBe(true)
    expect(await attrs(opts.operatorRole)).toBeUndefined()
  })

  it('refuses a BYPASSRLS role, naming the attribute and fix, without altering it', async () => {
    await admin.unsafe(`ALTER ROLE ${opts.runtimeRole} BYPASSRLS`)
    await expect(ensureRoles(cloudAdmin, { user: opts.runtimeRole, password: 'p' }, () => {}, opts))
      .rejects.toThrow(/BYPASSRLS[\s\S]*does not alter roles[\s\S]*the role list in its cluster manifest/)
    expect((await attrs(opts.runtimeRole))!.rolbypassrls).toBe(true)
  })
})

describe('the environment contract (both URLs, different roles, the same server)', () => {
  const A = 'postgres://admin:pw@db:5432/app'
  const R = 'postgres://app:pw@db:5432/app'

  it('is fine when both are present, different, and on the same server and database', () => {
    expect(checkRoleUrls({ DATABASE_ADMIN_URL: A, DATABASE_URL: R })).toMatchObject({ runtime: { user: 'app', password: 'pw' }, admin: { user: 'admin' } })
  })

  it('refuses each URL when it is absent or blank, naming it', () => {
    for (const bad of [undefined, '', '  ']) {
      expect(() => checkRoleUrls({ DATABASE_ADMIN_URL: A, DATABASE_URL: bad })).toThrow(/DATABASE_URL is required/)
      expect(() => checkRoleUrls({ DATABASE_ADMIN_URL: bad, DATABASE_URL: R })).toThrow(/DATABASE_ADMIN_URL is required/)
    }
  })

  it('refuses the same role in both URLs', () => {
    expect(() => checkRoleUrls({ DATABASE_ADMIN_URL: 'postgres://app:x@db:5432/app', DATABASE_URL: R })).toThrow(/same role \("app"\)/)
  })

  it('refuses different servers or databases (a runbook must change both)', () => {
    expect(() => checkRoleUrls({ DATABASE_ADMIN_URL: A, DATABASE_URL: 'postgres://app:pw@other:5432/app' })).toThrow(/different servers or databases/)
    expect(() => checkRoleUrls({ DATABASE_ADMIN_URL: A, DATABASE_URL: 'postgres://app:pw@db:5432/openfga' })).toThrow(/different servers or databases/)
    expect(() => checkRoleUrls({ DATABASE_ADMIN_URL: A, DATABASE_URL: 'postgres://app:pw@db:5433/app' })).toThrow(/different servers or databases/)
  })

  it('decodes a percent-encoded password, and treats an omitted port as 5432', () => {
    const r = checkRoleUrls({ DATABASE_ADMIN_URL: 'postgres://admin:p@db/app', DATABASE_URL: 'postgres://app:p%40ss%27w@db:5432/app' })
    expect(r.runtime.password).toBe("p@ss'w")
  })
})
