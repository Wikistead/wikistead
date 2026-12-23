// The migration runner takes an exclusive lock (two pods can roll out at once) and verifies checksums
// of applied migrations. These run the shipped `src/migrate.ts`.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { migrationChecksum } from '../db/migration-checksum.js'
import postgres from 'postgres'
import { describe, it, expect } from 'vitest'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
const serverDir = join(repoRoot, 'apps/server')
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli')

function runMigrate(dir: string, adminUrl: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [tsxCli, 'src/migrate.ts'], {
    cwd: serverDir,
    env: { ...process.env, MIGRATIONS_DIR: dir, DATABASE_ADMIN_URL: adminUrl },
    encoding: 'utf8',
    timeout: 60_000,
  })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

describe('the migration runner\'s lock and checksum', () => {
  it('refuses (exit non-zero) when an already-applied file\'s content changed on disk', async () => {
    const adminUrl = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL
    expect(adminUrl, 'the server test env carries a database').toBeTruthy()
    const dir = mkdtempSync(join(tmpdir(), 'wks-migrate-checksum-'))
    const marker = `zzz_probe_checksum_${process.pid}_${Date.now()}.sql`
    writeFileSync(join(dir, marker), 'SELECT 1;\n')
    const sql = postgres(adminUrl!, { max: 1, onnotice: () => {} })
    try {
      const first = runMigrate(dir, adminUrl!)
      expect(first.status, `first run should apply cleanly:\n${first.stderr}`).toBe(0)
      const [row] = await sql<{ checksum: string | null }[]>`SELECT checksum FROM schema_migrations WHERE filename = ${marker}`
      expect(row?.checksum, 'the applied row has no checksum recorded').toBe(migrationChecksum('SELECT 1;\n'))

      // Tamper: the file on disk now says something the recorded checksum does not agree with.
      writeFileSync(join(dir, marker), 'SELECT 2;\n')
      const second = runMigrate(dir, adminUrl!)
      expect(second.status, 'a tampered already-applied migration must refuse, not exit clean').not.toBe(0)
      expect(second.stderr, 'the refusal does not name the checksum mismatch').toMatch(/CHECKSUM MISMATCH/)
      // The message also says how to recover, since reverting is wrong once another environment has migrated.
      expect(second.stderr, 'must warn before restoring the original content').toMatch(/before restoring the original content/i)
      expect(second.stderr, 'must say to check the existing databases first').toMatch(/existing databases/i)
      expect(second.stderr, 'must say to add a new migration file').toMatch(/new migration file/)
    } finally {
      await sql`DELETE FROM schema_migrations WHERE filename = ${marker}`.catch(() => {})
      await sql.end()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 90_000)

  it('backfills a NULL checksum without re-running the DDL', async () => {
    const adminUrl = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL
    expect(adminUrl).toBeTruthy()
    const dir = mkdtempSync(join(tmpdir(), 'wks-migrate-backfill-'))
    const marker = `zzz_probe_backfill_${process.pid}_${Date.now()}.sql`
    const tableName = `zzz_probe_table_${process.pid}`
    // Not idempotent, so re-running it would fail.
    writeFileSync(join(dir, marker), `CREATE TABLE ${tableName} (id int);\n`)
    const sql = postgres(adminUrl!, { max: 1, onnotice: () => {} })
    try {
      // A row from before the checksum column: present, with a NULL checksum.
      await sql`
        CREATE TABLE IF NOT EXISTS schema_migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`
      await sql`ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT`
      await sql`INSERT INTO schema_migrations (filename, checksum) VALUES (${marker}, NULL)`
      await sql`CREATE TABLE ${sql(tableName)} (id int)` // pre-created, as if already applied

      const result = runMigrate(dir, adminUrl!)
      expect(result.status, `backfill run should succeed, not re-run the DDL:\n${result.stderr}`).toBe(0)
      expect(result.stdout, 'did not take the backfill path').toMatch(/checksum recorded/)
      const [row] = await sql<{ checksum: string | null }[]>`SELECT checksum FROM schema_migrations WHERE filename = ${marker}`
      expect(row?.checksum).toBe(migrationChecksum(`CREATE TABLE ${tableName} (id int);\n`))
    } finally {
      await sql`DELETE FROM schema_migrations WHERE filename = ${marker}`.catch(() => {})
      await sql`DROP TABLE IF EXISTS ${sql(tableName)}`.catch(() => {})
      await sql.end()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 90_000)

  it('two runners started at the same time do not double-apply or crash', async () => {
    const adminUrl = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL
    expect(adminUrl).toBeTruthy()
    const dir = mkdtempSync(join(tmpdir(), 'wks-migrate-race-'))
    const marker = `zzz_probe_race_${process.pid}_${Date.now()}.sql`
    writeFileSync(join(dir, marker), 'SELECT 1;\n')
    const sql = postgres(adminUrl!, { max: 1, onnotice: () => {} })
    const spawnOne = () => new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [tsxCli, 'src/migrate.ts'], {
        cwd: serverDir,
        env: { ...process.env, MIGRATIONS_DIR: dir, DATABASE_ADMIN_URL: adminUrl! },
        stdio: 'pipe',
      })
      child.on('exit', (code) => resolve(code))
    })
    try {
      const [a, b] = await Promise.all([spawnOne(), spawnOne()])
      expect([a, b], 'a concurrent runner crashed instead of waiting for the lock').toEqual([0, 0])
      const rows = await sql`SELECT filename FROM schema_migrations WHERE filename = ${marker}`
      expect(rows.length, 'the migration was applied more than once (or not at all)').toBe(1)
    } finally {
      await sql`DELETE FROM schema_migrations WHERE filename = ${marker}`.catch(() => {})
      await sql.end()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 90_000)
})
