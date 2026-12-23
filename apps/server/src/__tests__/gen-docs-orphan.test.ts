// docs:check reports files under docs/generated/brand/fonts/ that BRAND_ASSETS no longer lists.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { writeFileSync, rmSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
const genDocs = join(repoRoot, 'scripts/gen-docs.ts')

function runCheck() {
  return spawnSync('npx', ['tsx', genDocs, '--check'], { cwd: repoRoot, encoding: 'utf8', timeout: 30_000 })
}

describe('docs:check detects orphaned generated brand assets', () => {
  it('the current tree has no orphan', () => {
    const r = runCheck()
    expect(r.stdout + r.stderr).not.toMatch(/orphaned brand asset/)
  })

  it('reports a stray font file', () => {
    const strayPath = join(repoRoot, 'docs/generated/brand/fonts/__stray-test-file.woff2')
    expect(existsSync(strayPath), 'the stray file already exists').toBe(false)
    writeFileSync(strayPath, 'stray')
    try {
      const r = runCheck()
      expect(r.stdout + r.stderr).toMatch(/STALE: orphaned brand asset — docs\/generated\/brand\/fonts\/__stray-test-file\.woff2/)
      expect(r.status, 'an orphan fails the check').not.toBe(0)
    } finally {
      rmSync(strayPath, { force: true })
    }
    // A leftover would make every later run report an orphan.
    expect(existsSync(strayPath)).toBe(false)
  })

  it('does not flag tokens.css from another generator', () => {
    const r = runCheck()
    expect(r.stdout + r.stderr, 'tokens.css is SURFACES output sharing docs/generated/brand/, not a BRAND_ASSETS orphan').not.toMatch(
      /orphaned brand asset.*tokens\.css/,
    )
  })
})
