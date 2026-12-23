// Refuse to start when the image ships migrations the database has not applied, instead of failing
// later with 42703 on the first request that touches a new column. Compares file names against
// schema_migrations (the ledger migrate.ts writes). A missing ledger means nothing was applied.
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Sql } from 'postgres'
import { chooseMigrationsDir } from '../migrations-dir.js'
import { readBoolEnv } from '../env-bool.js'

/** Pure: the shipped files the ledger has not recorded, in apply order. */
export function pendingMigrations(shipped: readonly string[], applied: ReadonlySet<string>): string[] {
  return shipped.filter((f) => f.endsWith('.sql') && !applied.has(f)).sort()
}

export type MigrationGuardVerdict =
  | { kind: 'fresh' }
  | { kind: 'pending'; files: string[] }
  | { kind: 'no-ledger' }
  | { kind: 'no-dir'; candidates: string[] }
  | { kind: 'named-missing'; named: string }

/** The decision, with the two reads handed in so a test can pick the database and the tree. */
export async function judgeMigrations(args: {
  shipped: () => Promise<readonly string[]>
  /** `null` when schema_migrations does not exist. */
  applied: () => Promise<ReadonlySet<string> | null>
}): Promise<MigrationGuardVerdict> {
  const applied = await args.applied()
  if (applied === null) return { kind: 'no-ledger' }
  const pending = pendingMigrations(await args.shipped(), applied)
  return pending.length ? { kind: 'pending', files: pending } : { kind: 'fresh' }
}

/** Reads the ledger through the app's own pool. Returns `null` when the table is not there (42P01). */
export async function appliedFromDb(sql: Sql): Promise<ReadonlySet<string> | null> {
  try {
    const rows = await sql<{ filename: string }[]>`SELECT filename FROM schema_migrations`
    return new Set(rows.map((r) => r.filename))
  } catch (e) {
    if ((e as { code?: string }).code === '42P01') return null
    throw e
  }
}

/** The files the running image ships, from the same resolver migrate.ts uses. */
export function shippedFromTree(moduleDir: string, env: Record<string, string | undefined>):
  | { kind: 'found'; list: () => Promise<readonly string[]> }
  | { kind: 'named-missing'; named: string }
  | { kind: 'no-dir'; candidates: string[] } {
  const choice = chooseMigrationsDir(moduleDir, env, existsSync)
  if (choice.kind === 'named-missing') return choice
  if (choice.kind === 'none') return { kind: 'no-dir', candidates: choice.candidates }
  const dir = choice.dir
  return { kind: 'found', list: async () => (await readdir(dir)).filter((f) => f.endsWith('.sql')) }
}

/** Boot-time: refuse (exit 1, naming the files) unless every shipped migration is in the ledger. */
export async function assertMigrationsApplied(sql: Sql): Promise<void> {
  if (readBoolEnv('WIKISTEAD_SKIP_MIGRATION_GUARD', process.env.WIKISTEAD_SKIP_MIGRATION_GUARD, { escapeHatch: true })) return
  // The resolver is written for migrate.ts's directory (src/ or dist/), and this file sits one below it.
  const moduleDir = fileURLToPath(new URL('..', import.meta.url))
  const tree = shippedFromTree(moduleDir, process.env)
  if (tree.kind === 'named-missing') {
    console.error(`MIGRATIONS_DIR is set to ${tree.named}, and there is no directory there.`)
    process.exit(1)
  }
  if (tree.kind === 'no-dir') {
    // No SQL in this tree: leave the decision to the migrate runner.
    console.warn('migration guard: no migrations directory found; skipping. Looked in:\n  ' + tree.candidates.join('\n  '))
    return
  }
  const verdict = await judgeMigrations({ shipped: tree.list, applied: () => appliedFromDb(sql) })
  if (verdict.kind === 'fresh') return
  if (verdict.kind === 'no-ledger') {
    console.error('FATAL: this database has never been migrated (no schema_migrations table). Run the migrate job first.')
  } else if (verdict.kind === 'pending') {
    console.error(`FATAL: ${verdict.files.length} migration(s) this image ships are not applied to the database:\n  ${verdict.files.join('\n  ')}`)
    console.error('Run the migrate job (node dist/migrate.js) against this database, then start the server.')
  }
  console.error('Set WIKISTEAD_SKIP_MIGRATION_GUARD=true to start anyway (you will get 42703 where the schema is missing).')
  process.exit(1)
}
