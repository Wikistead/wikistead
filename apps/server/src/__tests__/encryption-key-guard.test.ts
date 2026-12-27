// The boot check of OIDC_SECRET_ENC_KEY against the secrets stored in the database. Its own database, because it
// looks at every tenant. The restricted role reads it, as in production.
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import postgres from 'postgres'
import { encryptSecret } from '../auth/secret-crypto.js'
import { encryptedColumns, judgeEncryptionKey, assertEncryptionKeyMatches } from '../db/encryption-key-guard.js'

const captured: Error[] = []
const ADMIN = process.env.DATABASE_ADMIN_URL!
const RUNTIME = process.env.DATABASE_URL!
const name = `enc_guard_${randomBytes(4).toString('hex')}`
const inDb = (url: string, db: string) => { const u = new URL(url); u.pathname = `/${db}`; return u.toString() }
const quiet = { max: 1, onnotice: () => {} }

const server = postgres(ADMIN, quiet)
let admin: postgres.Sql
let app: postgres.Sql
const KEY = process.env.OIDC_SECRET_ENC_KEY
const [right, other] = [randomBytes(32).toString('base64'), randomBytes(32).toString('base64')]
const encryptedWith = (key: string, text: string) => {
  process.env.OIDC_SECRET_ENC_KEY = key
  const value = encryptSecret(text)
  process.env.OIDC_SECRET_ENC_KEY = right
  return value
}

beforeAll(async () => {
  await server.unsafe(`CREATE DATABASE ${name}`)
  admin = postgres(inDb(ADMIN, name), quiet)
  app = postgres(inDb(RUNTIME, name), quiet)
  const role = new URL(RUNTIME).username
  // The shapes the migrations make: a table per tenant behind row-level security, its copy for a promoted
  // tenant in a schema of its own, and a table without row-level security.
  await admin.unsafe(`
    CREATE TABLE tenants (id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    INSERT INTO tenants (id) VALUES ('a'), ('b'), ('c');
    CREATE SCHEMA ns_c;
    CREATE TABLE hooks (tenant_id TEXT NOT NULL, secret_enc TEXT);
    CREATE TABLE ns_c.hooks (tenant_id TEXT NOT NULL, secret_enc TEXT);
    CREATE TABLE accounts (totp_secret_enc TEXT);
    CREATE TABLE hidden (key_enc TEXT);
    GRANT USAGE ON SCHEMA public, ns_c TO ${role};
    GRANT SELECT ON tenants, hooks, ns_c.hooks, accounts TO ${role};
  `)
  for (const table of ['hooks', 'ns_c.hooks']) {
    await admin.unsafe(`
      ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation ON ${table} USING (tenant_id = current_setting('app.tenant_id', TRUE));
    `)
  }
})

beforeEach(async () => {
  captured.length = 0
  process.env.OIDC_SECRET_ENC_KEY = right
  await admin.unsafe('TRUNCATE hooks, ns_c.hooks, accounts')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

afterAll(async () => {
  process.env.OIDC_SECRET_ENC_KEY = KEY
  await app?.end({ timeout: 1 })
  await admin?.end({ timeout: 1 })
  await server.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  await server.end({ timeout: 1 })
})

const put = async (table: string, tenant: string, value: string) => { await admin.unsafe(`INSERT INTO ${table} VALUES ($1, $2)`, [tenant, value]) }

/** Runs the boot check with the process exit and the log caught. */
async function boot() {
  const lines: string[] = []
  vi.spyOn(console, 'error').mockImplementation((...args) => { lines.push(args.join(' ')) })
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit') }) as never)
  await assertEncryptionKeyMatches(app, (err) => { captured.push(err as Error) }).catch((e: Error) => { if (e.message !== 'exit') throw e })
  return { log: lines.join('\n'), exits: exit.mock.calls.map(([code]) => code) }
}

describe('the encryption key check at boot', () => {
  it('starts when nothing is stored yet', async () => {
    expect(await boot()).toEqual({ log: '', exits: [] })
  })

  it('starts with the key the secrets were encrypted with', async () => {
    await put('hooks', 'a', encryptedWith(right, 'one'))
    await put('ns_c.hooks', 'c', encryptedWith(right, 'two'))
    expect(await boot()).toEqual({ log: '', exits: [] })
    expect(captured).toEqual([])
  })

  it.each([
    ['a workspace', () => put('hooks', 'b', encryptedWith(other, 'one'))],
    ['a workspace with its own schema', () => put('ns_c.hooks', 'c', encryptedWith(other, 'one'))],
    ['a table shared by all workspaces', async () => { await admin`INSERT INTO accounts VALUES (${encryptedWith(other, 'one')})` }],
  ])('refuses a key that opens nothing, for a secret of %s', async (_where, store) => {
    await store()
    const { log, exits } = await boot()
    expect(exits).toEqual([1])
    expect(log).toContain('none of the 1 secret(s)')
    expect(log).toContain('Put the previous value of OIDC_SECRET_ENC_KEY back')
    expect(log).not.toContain(right)
  })

  it('starts when only some secrets cannot be read, and reports it once without a value or an id', async () => {
    const bad = encryptedWith(other, 'one')
    await put('hooks', 'a', bad)
    await put('ns_c.hooks', 'c', bad)
    await put('hooks', 'b', encryptedWith(right, 'two'))
    const { log, exits } = await boot()
    expect(exits).toEqual([])
    expect(captured).toHaveLength(1)
    expect(captured[0]!.message).toContain('hooks.secret_enc: 2')
    expect(log).toBe(captured[0]!.message)
    for (const secret of [bad, right, 'ns_c']) expect(log).not.toContain(secret)
  })

  it('looks past the sample before it refuses', async () => {
    await put('hooks', 'a', encryptedWith(other, 'one'))
    await put('hooks', 'a', encryptedWith(other, 'two'))
    await put('hooks', 'b', encryptedWith(right, 'three'))
    expect(await judgeEncryptionKey(app, { perColumn: 1, tenants: 1 })).toMatchObject({ kind: 'some-unreadable', opened: 1 })
  })

  it('starts with a wrong key when the escape hatch is set', async () => {
    await put('hooks', 'a', encryptedWith(other, 'one'))
    vi.stubEnv('WIKISTEAD_SKIP_ENCRYPTION_KEY_GUARD', 'true')
    expect((await boot()).exits).toEqual([])
  })

  it('finds every kind of encrypted secret the shipped schema stores', async () => {
    const live = postgres(RUNTIME, quiet)
    try {
      const names = new Set((await encryptedColumns(live)).map((c) => c.name))
      for (const known of ['tenant_oidc.client_secret_enc', 'webhooks.secret_enc', 'member_totp_secrets.secret_enc', 'ai_provider_configs.api_key_enc', 'invite_links.token_enc']) {
        expect(names).toContain(known)
      }
    } finally {
      await live.end({ timeout: 1 })
    }
  })
})
