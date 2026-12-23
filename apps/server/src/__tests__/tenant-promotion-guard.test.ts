// The script is spawned because the guard is in its main block, which does not run on import.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const REPO = join(import.meta.dirname, '../../../..')
const SCRIPT = join(REPO, 'apps/server/src/scripts/promote-tenant.ts')

function run(env: Record<string, string> = {}) {
  const r = spawnSync('npx', ['tsx', SCRIPT, 'no-such-tenant-promotion'], {
    cwd: REPO, encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, ...env },
  })
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

describe('tenant promotion guard', () => {
  it('refuses without the override and explains why', () => {
    const r = run()
    expect(r.code, 'should exit 1').toBe(1)
    expect(r.out).toContain('promotion is closed')
    expect(r.out, 'should name the override').toContain('WIKISTEAD_ALLOW_PROMOTION')
  }, 130_000)

  it('passes the guard with the override (then fails on the unknown tenant)', () => {
    // Past the guard the script fails at its own tenant lookup, while an ignored override would print the refusal.
    const r = run({ WIKISTEAD_ALLOW_PROMOTION: '1' })
    expect(r.out, 'should reach the tenant lookup').toContain('tenant not found')
    expect(r.out, 'should not print the refusal').not.toContain('promotion is closed')
  }, 130_000)
})
