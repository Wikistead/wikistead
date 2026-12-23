// Locates the migration SQL in a repository checkout, in the deployed image (/app/migrations), or at
// a path named by MIGRATIONS_DIR. Kept out of migrate.ts, which runs migrations on import.
import { resolve } from 'node:path'

/** The places a migration directory can be, in the order they win. */
export function migrationsDirCandidates(moduleDir: string, env: Record<string, string | undefined>): string[] {
  // Resolved so the paths print cleanly when nothing is found.
  const named = env.MIGRATIONS_DIR?.trim()
  return [
    ...(named ? [named] : []),
    // The image: /app/migrations beside /app/dist.
    resolve(moduleDir, '..', 'migrations'),
    // The repository, where src and dist sit at the same depth.
    resolve(moduleDir, '..', '..', '..', 'infra', 'db', 'migrations'),
  ]
}

/** The first candidate that exists, or null. The runner calls `chooseMigrationsDir` instead. */
export function pickMigrationsDir(candidates: readonly string[], exists: (path: string) => boolean): string | null {
  for (const candidate of candidates) if (exists(candidate)) return candidate
  return null
}

/**
 * A MIGRATIONS_DIR that does not exist is an error with no fallthrough: falling back would run
 * the SQL baked into the image instead of what the operator meant to mount.
 */
export type MigrationsDirChoice =
  | { kind: 'found'; dir: string }
  | { kind: 'named-missing'; named: string }
  | { kind: 'none'; candidates: string[] }

export function chooseMigrationsDir(
  moduleDir: string,
  env: Record<string, string | undefined>,
  exists: (path: string) => boolean,
): MigrationsDirChoice {
  const candidates = migrationsDirCandidates(moduleDir, env)
  const named = env.MIGRATIONS_DIR?.trim()
  if (named && !exists(named)) return { kind: 'named-missing', named }
  const dir = pickMigrationsDir(candidates, exists)
  return dir ? { kind: 'found', dir } : { kind: 'none', candidates }
}
