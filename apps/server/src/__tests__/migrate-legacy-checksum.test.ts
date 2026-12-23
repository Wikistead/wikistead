// The migration runner against databases that recorded raw (legacy) checksums: a comment-only edit
// is accepted through the ledger, a SQL change is refused with or without it. These run the shipped
// src/migrate.ts against the server-test database.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import postgres from 'postgres'
import { describe, it, expect } from 'vitest'
import { legacyChecksum, legacyEntry, migrationChecksum } from '../db/migration-checksum.js'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
const serverDir = join(repoRoot, 'apps/server')
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli')

function runMigrate(dir: string, adminUrl: string) {
  const r = spawnSync(process.execPath, [tsxCli, 'src/migrate.ts'], {
    cwd: serverDir,
    env: { ...process.env, MIGRATIONS_DIR: dir, DATABASE_ADMIN_URL: adminUrl },
    encoding: 'utf8',
    timeout: 60_000,
  })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

const ORIGINAL = (table: string) => `-- Migration 42: a scratch table\nCREATE TABLE ${table} (id int); -- why it exists\nCOMMENT ON TABLE ${table} IS 'scratch (first version)';\n`
// Whitespace may move between tokens but must not appear where there was none: `(id` stays `(id`.
const COMMENT_ONLY = (table: string) => `-- Creates a scratch table.\n\nCREATE   TABLE ${table}\n  (id int);\nCOMMENT ON TABLE ${table} IS 'scratch';\n`
const SEMANTIC = (table: string) => `-- Creates a scratch table.\nCREATE TABLE ${table} (id bigint);\n`

/**
 * A database that applied ORIGINAL under the raw scheme: the table exists and schema_migrations holds
 * the raw sha256. The DDL is not idempotent, so a runner that re-applied it would fail loudly.
 */
async function legacyDatabase(sql: postgres.Sql, file: string, table: string) {
  await sql`CREATE TABLE IF NOT EXISTS schema_migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`
  await sql`ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT`
  await sql`CREATE TABLE ${sql(table)} (id int)`
  await sql`INSERT INTO schema_migrations (filename, checksum) VALUES (${file}, ${legacyChecksum(ORIGINAL(table))})`
}

async function scenario(
  name: string,
  body: (ctx: { dir: string; file: string; table: string; sql: postgres.Sql; adminUrl: string }) => Promise<void>,
) {
  const adminUrl = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL
  expect(adminUrl, 'the server test env carries a database').toBeTruthy()
  const dir = mkdtempSync(join(tmpdir(), `wks-legacy-checksum-${name}-`))
  const file = `zzz_probe_legacy_${name}_${process.pid}_${Date.now()}.sql`
  const table = `zzz_probe_legacy_${name}_${process.pid}`
  const sql = postgres(adminUrl!, { max: 1, onnotice: () => {} })
  try {
    await body({ dir, file, table, sql, adminUrl: adminUrl! })
  } finally {
    await sql`DELETE FROM schema_migrations WHERE filename = ${file}`.catch(() => {})
    await sql`DROP TABLE IF EXISTS ${sql(table)}`.catch(() => {})
    await sql.end()
    rmSync(dir, { recursive: true, force: true })
  }
}

const recorded = async (sql: postgres.Sql, file: string) =>
  (await sql<{ checksum: string | null }[]>`SELECT checksum FROM schema_migrations WHERE filename = ${file}`)[0]?.checksum

describe('the migration runner and legacy raw checksums', () => {
  it('records the v2 checksum when it applies a migration', async () => {
    await scenario('apply', async ({ dir, file, table, sql, adminUrl }) => {
      writeFileSync(join(dir, file), ORIGINAL(table))
      const r = runMigrate(dir, adminUrl)
      expect(r.status, r.stderr).toBe(0)
      expect(await recorded(sql, file)).toBe(migrationChecksum(ORIGINAL(table)))

      // A v2 record survives a comment rewrite and refuses a SQL change.
      writeFileSync(join(dir, file), COMMENT_ONLY(table))
      expect(runMigrate(dir, adminUrl).status).toBe(0)
      writeFileSync(join(dir, file), SEMANTIC(table))
      const refused = runMigrate(dir, adminUrl)
      expect(refused.status).not.toBe(0)
      expect(refused.stderr).toMatch(/CHECKSUM MISMATCH/)
    })
  }, 120_000)

  it('accepts a legacy raw record for an unedited file without a ledger and leaves it', async () => {
    await scenario('unedited', async ({ dir, file, table, sql, adminUrl }) => {
      await legacyDatabase(sql, file, table)
      writeFileSync(join(dir, file), ORIGINAL(table))
      const r = runMigrate(dir, adminUrl)
      expect(r.status, r.stderr).toBe(0)
      expect(await recorded(sql, file), 'a rollback needs the raw checksum in this row').toBe(legacyChecksum(ORIGINAL(table)))
    })
  }, 120_000)

  it('accepts a legacy raw record after a comment-only rewrite when the ledger lists it', async () => {
    await scenario('comment', async ({ dir, file, table, sql, adminUrl }) => {
      await legacyDatabase(sql, file, table)
      writeFileSync(join(dir, file), COMMENT_ONLY(table))
      writeFileSync(join(dir, 'legacy-checksums.json'), JSON.stringify({ [file]: [legacyEntry(ORIGINAL(table))] }))
      const r = runMigrate(dir, adminUrl)
      expect(r.status, r.stderr).toBe(0)
      expect(r.stdout).toContain(`skip  ${file}`)
      expect(await recorded(sql, file)).toBe(legacyChecksum(ORIGINAL(table)))
    })
  }, 120_000)

  it('refuses a legacy raw record after a SQL change, even though the ledger lists the original', async () => {
    await scenario('semantic', async ({ dir, file, table, sql, adminUrl }) => {
      await legacyDatabase(sql, file, table)
      writeFileSync(join(dir, file), SEMANTIC(table))
      writeFileSync(join(dir, 'legacy-checksums.json'), JSON.stringify({ [file]: [legacyEntry(ORIGINAL(table))] }))
      const r = runMigrate(dir, adminUrl)
      expect(r.status).not.toBe(0)
      expect(r.stderr).toMatch(/CHECKSUM MISMATCH/)
      expect(r.stderr).toContain(file)
    })
  }, 120_000)

  it('refuses a legacy raw record after a comment-only rewrite with no ledger', async () => {
    await scenario('noledger', async ({ dir, file, table, sql, adminUrl }) => {
      await legacyDatabase(sql, file, table)
      writeFileSync(join(dir, file), COMMENT_ONLY(table))
      const r = runMigrate(dir, adminUrl)
      expect(r.status).not.toBe(0)
      expect(r.stderr).toMatch(/legacy-checksums\.json is missing/)
    })
  }, 120_000)

  it('refuses to run with a corrupt ledger', async () => {
    await scenario('corrupt', async ({ dir, file, table, adminUrl }) => {
      writeFileSync(join(dir, file), ORIGINAL(table))
      writeFileSync(join(dir, 'legacy-checksums.json'), '{"x.sql": ["not a checksum"]}')
      const r = runMigrate(dir, adminUrl)
      expect(r.status).not.toBe(0)
      expect(r.stderr).toMatch(/legacy checksum ledger/)
    })
  }, 120_000)
})
