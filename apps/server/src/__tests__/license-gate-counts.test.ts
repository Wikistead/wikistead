// The licence check must fail when it checked no dependency at all.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'

const REPO = join(import.meta.dirname, '../../../..')
const GATE = join(REPO, 'scripts/check-licenses.mjs')

/** Run the shipped gate, optionally with a bent PATH, and report both streams. */
function runGate(env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [GATE], {
    cwd: REPO,
    encoding: 'utf8',
    // Refusals go to stderr and success to stdout, so capture both.
    env: { ...process.env, ...env },
  })
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

/** Puts a fake `pnpm` printing `stdout` first on PATH, for outputs that a broken environment cannot produce. */
function withFakePnpm(stdout: string): { PATH: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'lic-shim-'))
  const shim = join(dir, 'pnpm')
  writeFileSync(shim, `#!/bin/sh\ncat <<'JSON'\n${stdout}\nJSON\n`)
  chmodSync(shim, 0o755)
  return { PATH: `${dir}${delimiter}${process.env.PATH}`, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

describe('the licence check reports how many dependencies it checked', () => {
  it('passes on this repository, and names the count', () => {
    const { code, out } = runGate()
    expect(code, out).toBe(0)
    // The success line must include the count.
    const n = /(\d+) production dependencies judged/.exec(out)
    expect(n, `the success line must carry the count, got: ${out.trim()}`).toBeTruthy()
    expect(Number(n![1]), 'this repository has production dependencies').toBeGreaterThan(100)
    console.error(`the gate judged ${n![1]} production dependencies`)
  })

  it('fails when pnpm is missing instead of reporting no dependencies', () => {
    // Otherwise a release could be cut from a run that checked nothing.
    const { code, out } = runGate({ PATH: '/nonexistent' })
    expect(code, out).toBe(1)
    expect(out).toMatch(/could not read the dependency licenses|answered with nothing/)
    // stderr must say why, so a clean tree can be told apart from broken tooling.
    expect(out, 'the refusal names the allowlist').toMatch(/license allowlist/)
  })

  it('refuses a well-formed empty answer', () => {
    // `{}` parses and iterates without error.
    const { PATH, cleanup } = withFakePnpm('{}')
    try {
      const { code, out } = runGate({ PATH })
      expect(code, out).toBe(1)
      expect(out).toMatch(/judged 0 dependencies/)
      expect(out).not.toMatch(/all production dependencies are permissive/)
    } finally { cleanup() }
  })

  it('refuses when every listed package is one of ours', () => {
    // Workspace packages are skipped, and skipped packages do not count as checked.
    const onlyOurs = JSON.stringify({ MIT: [{ name: '@wikistead/server', versions: ['0.0.0'] }, { name: 'wikistead', versions: ['0.0.0'] }] })
    const { PATH, cleanup } = withFakePnpm(onlyOurs)
    try {
      const { code, out } = runGate({ PATH })
      expect(code, out).toBe(1)
      expect(out).toMatch(/judged 0 dependencies/)
      // The message distinguishes skipped packages from an empty answer.
      expect(out).toMatch(/2 package\(s\) skipped as our own/)
    } finally { cleanup() }
  })

  it('a real package in the fake answer is checked', () => {
    // Checks that the fake itself is not what makes the cases above fail.
    const oneReal = JSON.stringify({ MIT: [{ name: 'left-pad', versions: ['1.3.0'] }] })
    const { PATH, cleanup } = withFakePnpm(oneReal)
    try {
      const { code, out } = runGate({ PATH })
      expect(code, out).toBe(0)
      expect(out).toMatch(/1 production dependencies judged/)
    } finally { cleanup() }
  })

  it('the refusal never claims the dependencies are permissive', () => {
    const { code, out } = runGate({ PATH: '/nonexistent' })
    expect(code).toBe(1)
    // Nothing was scanned, so no result is reported.

    expect(out).not.toMatch(/all production dependencies are permissive/)
  })
})
