// The revisions-gc CLI must exit non-zero, naming the missing variable, when only the runtime
// DATABASE_URL is set. Run as a child process.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const SERVER_DIR = join(import.meta.dirname, '../..')
const TSX = join(SERVER_DIR, 'node_modules/.bin/tsx')
const RUNTIME = process.env.DATABASE_URL!

function cli(env: Record<string, string | undefined>) {
  const base: Record<string, string | undefined> = { ...process.env, DATABASE_URL: undefined, DATABASE_ADMIN_URL: undefined }
  const r = spawnSync(TSX, ['src/scripts/revisions-gc.ts', '--prune-retention'], {
    cwd: SERVER_DIR,
    env: { ...base, ...env } as NodeJS.ProcessEnv,
    encoding: 'utf8',
    timeout: 30_000,
  })
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` }
}

describe('revisions-gc --prune-retention requires the admin URL', () => {
  it('exits non-zero without falling back to DATABASE_URL', () => {
    const r = cli({ DATABASE_URL: RUNTIME })
    expect(r.code).not.toBe(0)
    expect(r.out).toMatch(/DATABASE_ADMIN_URL is required for revisions-gc/)
    // Refused before the pruner or the orphan scan printed anything.
    expect(r.out).not.toMatch(/revisions:gc/)
  })

  it('refuses a blank DATABASE_ADMIN_URL the same way', () => {
    const r = cli({ DATABASE_ADMIN_URL: '  ', DATABASE_URL: RUNTIME })
    expect(r.code).not.toBe(0)
    expect(r.out).toMatch(/DATABASE_ADMIN_URL is required for revisions-gc/)
  })
})
