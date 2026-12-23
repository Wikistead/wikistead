// The runtime role guard accepts the seeded `app` role and refuses roles with too much privilege.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool, assertRuntimeRoleOk } from '../db/pool.js'
import { assertRuntimeRoleRestricted, PrivilegedRuntimeRoleError } from '@wikistead/auth'
// Each entry point is started with the superuser URL as DATABASE_URL and must exit. Each child runs in
// its own process group, killed as a whole on timeout: `tsx` starts the real process as a child, so
// killing only the wrapper would leave a server subscribed to Valkey and disturb other suites.
import { spawn } from 'node:child_process'
import { join } from 'node:path'

const ADMIN_URL = process.env.DATABASE_ADMIN_URL!
const tag = Math.random().toString(36).slice(2, 8)
const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {} })
const opened: postgres.Sql[] = []
const roles: string[] = []

function connectAs(user: string): postgres.Sql {
  const u = new URL(ADMIN_URL); u.username = user; u.password = `pw-${tag}`
  const s = postgres(u.toString(), { max: 1, onnotice: () => {} })
  opened.push(s)
  return s
}
async function mkRole(name: string, attrs: string) {
  await admin.unsafe(`CREATE ROLE ${name} LOGIN PASSWORD 'pw-${tag}' ${attrs}`)
  roles.push(name)
  return connectAs(name)
}
const guard = (s: postgres.Sql) => assertRuntimeRoleRestricted(s as never, 'the server')

afterAll(async () => {
  for (const s of opened) await s.end({ timeout: 1 }).catch(() => {})
  await admin.unsafe(`DROP SCHEMA IF EXISTS own_${tag} CASCADE`).catch(() => {})
  for (const r of roles) await admin.unsafe(`DROP ROLE IF EXISTS ${r}`).catch(() => {})
  await admin.end({ timeout: 1 })
})

describe('the runtime role must be subject to RLS', () => {
  it('passes for the restricted `app` role', async () => {
    await expect(assertRuntimeRoleOk(pool)).resolves.toBeUndefined()
  })

  it('refuses a superuser, naming the role', async () => {
    const err = await guard(admin).catch((e) => e)
    expect(err).toBeInstanceOf(PrivilegedRuntimeRoleError)
    expect(err.message).toMatch(/refused to start: the server connects to the database as "\w+", which is a superuser/)
    expect(err.message).toMatch(/DATABASE_ADMIN_URL/)
    expect(err.message).toMatch(/Moving an existing install to the restricted database role/)
  })

  it('refuses a BYPASSRLS role that is not a superuser', async () => {
    const s = await mkRole(`rr_byp_${tag}`, 'NOSUPERUSER BYPASSRLS')
    await expect(guard(s)).rejects.toThrow(/which has BYPASSRLS/)
  })

  it('refuses a role that owns a table, naming the table', async () => {
    const s = await mkRole(`rr_own_${tag}`, 'NOSUPERUSER NOBYPASSRLS')
    await admin.unsafe(`CREATE SCHEMA own_${tag}`)
    await admin.unsafe(`CREATE TABLE own_${tag}.tenant_rows (id int)`)
    await admin.unsafe(`ALTER TABLE own_${tag}.tenant_rows OWNER TO rr_own_${tag}`)
    await expect(guard(s)).rejects.toThrow(new RegExp(`owns 1 relation\\(s\\) \\(own_${tag}\\.tenant_rows\\)`))
  })

  it('passes a role that owns only a temporary table', async () => {
    const s = await mkRole(`rr_ok_${tag}`, 'NOSUPERUSER NOBYPASSRLS')
    await s.unsafe('CREATE TEMP TABLE scratch_roleguard (id int)')
    await expect(guard(s)).resolves.toBeUndefined()
  })
})

describe('test runtime role', () => {
  it('has rolsuper and rolbypassrls false', async () => {
    const [r] = await pool<{ name: string; rolsuper: boolean; rolbypassrls: boolean }[]>`
      SELECT current_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
    expect(r).toMatchObject({ name: 'app', rolsuper: false, rolbypassrls: false })
  })
})

function runToExit(cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }, timeoutMs: number): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout!.on('data', (d) => { out += d })
    child.stderr!.on('data', (d) => { out += d })
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid!, 'SIGKILL') } catch { /* already gone */ } }, timeoutMs)
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: timedOut ? null : code, out }) })
  })
}

describe('server and collab refuse a privileged role at boot', () => {
  const root = join(import.meta.dirname, '../../../..')
  const env = { ...process.env, DATABASE_URL: ADMIN_URL, SERVER_PORT: '0', COLLAB_PORT: '0', PORT: '0' } as NodeJS.ProcessEnv

  for (const [name, cwd] of [['the API server', 'apps/server'], ['collab', 'apps/collab']] as const) {
    it(`${name} exits non-zero, naming the role, before it listens`, async () => {
      const r = await runToExit(join(root, cwd, 'node_modules/.bin/tsx'), ['src/index.ts'], { cwd: join(root, cwd), env }, 30_000)
      expect(r.status, `exit status (null: still running, killed):\n${r.out.slice(-600)}`).not.toBeNull()
      expect(r.status).not.toBe(0)
      expect(r.out).toMatch(/refused to start: (the server|collab) connects to the database as "\w+", which is a superuser/)
    }, 60_000)
  }
})
