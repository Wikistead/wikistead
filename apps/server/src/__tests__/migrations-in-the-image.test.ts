// The server image must be able to create the database on its own: the runner looks where the image
// puts the SQL.
import { existsSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import postgres from 'postgres'
import { describe, it, expect } from 'vitest'
import { migrationsDirCandidates, pickMigrationsDir, chooseMigrationsDir } from '../migrations-dir.js'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..')

describe('the schema ships with the image that needs it', () => {
  it('the runner finds the SQL in a deploy tree, where the image puts it', () => {
    // In the image the runner is under /app/dist and the SQL at /app/migrations.
    const present = new Set(['/app/migrations'])
    const chosen = pickMigrationsDir(migrationsDirCandidates('/app/dist/', {}), (p) => present.has(p))
    expect(chosen).toBe('/app/migrations')
  })

  it('the runner still finds the SQL in a checkout, compiled or not', () => {
    for (const moduleDir of ['/repo/apps/server/src/', '/repo/apps/server/dist/']) {
      const present = new Set(['/repo/infra/db/migrations'])
      const chosen = pickMigrationsDir(migrationsDirCandidates(moduleDir, {}), (p) => present.has(p))
      expect(chosen, moduleDir).toBe('/repo/infra/db/migrations')
    }
  })

  it('a named directory wins over both, and nothing found answers null', () => {
    const named = migrationsDirCandidates('/app/dist/', { MIGRATIONS_DIR: '/mnt/sql' })
    expect(pickMigrationsDir(named, (p) => p === '/mnt/sql' || p === '/app/migrations')).toBe('/mnt/sql')
    // Returns null. With a guess, a run could report success without migrating anything.
    expect(pickMigrationsDir(migrationsDirCandidates('/app/dist/', {}), () => false)).toBeNull()
  })

  // Runs the shipped runner against a named directory with one marker migration, which it must record.
  it("the resolver's answer is what the runner reads: checked by running it", async () => {
    const adminUrl = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL
    expect(adminUrl, 'the server test env carries a database').toBeTruthy()
    const dir = mkdtempSync(join(tmpdir(), 'wks-image-'))
    const marker = `zzz_probe_image_${process.pid}_${Date.now()}.sql`
    writeFileSync(join(dir, marker), 'SELECT 1;\n')
    const sql = postgres(adminUrl!, { max: 1, onnotice: () => {} })
    try {
      execFileSync(process.execPath, [createRequire(import.meta.url).resolve('tsx/cli'), 'src/migrate.ts'], {
        cwd: join(repoRoot, 'apps/server'),
        env: { ...process.env, MIGRATIONS_DIR: dir, DATABASE_ADMIN_URL: adminUrl! },
        stdio: 'pipe',
        timeout: 60_000,
      })
      const rows = await sql`SELECT 1 FROM schema_migrations WHERE filename = ${marker}`
      expect(rows.length, "runner did not apply the named directory").toBe(1)
    } finally {
      await sql`DELETE FROM schema_migrations WHERE filename = ${marker}`.catch(() => {})
      await sql.end()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 90_000)

  // A missing MIGRATIONS_DIR must not fall back to the SQL baked into the image.
  it('a named directory that is not there refuses instead of falling back', () => {
    const present = new Set(['/app/migrations', '/repo/infra/db/migrations'])
    const choice = chooseMigrationsDir('/app/dist/', { MIGRATIONS_DIR: '/nonexistent' }, (p) => present.has(p))
    expect(choice).toEqual({ kind: 'named-missing', named: '/nonexistent' })
  })

  it('an existing named directory still wins', () => {
    // An existing named directory must still work.
    const choice = chooseMigrationsDir('/app/dist/', { MIGRATIONS_DIR: '/mnt/sql' }, (p) => p === '/mnt/sql' || p === '/app/migrations')
    expect(choice).toEqual({ kind: 'found', dir: '/mnt/sql' })
    // Without a name, the deploy tree comes before the checkout.
    expect(chooseMigrationsDir('/app/dist/', {}, (p) => p === '/app/migrations')).toEqual({ kind: 'found', dir: '/app/migrations' })
    expect(chooseMigrationsDir('/repo/apps/server/dist/', {}, (p) => p === '/repo/infra/db/migrations'))
      .toEqual({ kind: 'found', dir: '/repo/infra/db/migrations' })
    // Nothing found reports what was looked at.
    const none = chooseMigrationsDir('/app/dist/', {}, () => false)
    expect(none.kind).toBe('none')
    expect(none.kind === 'none' && none.candidates.length, 'the refusal has to say where it looked').toBeGreaterThan(1)
  })

  it('the migrations directory holds SQL', () => {
    const dir = join(repoRoot, 'infra/db/migrations')
    expect(existsSync(dir)).toBe(true)
    const sql = readdirSync(dir).filter((f) => f.endsWith('.sql'))
    // A lower bound, since the count grows.
    expect(sql.length, 'migrations directory is empty or missing').toBeGreaterThan(100)
  })
})
