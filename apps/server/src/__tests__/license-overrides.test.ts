// License decisions for the DOCX reader's dependencies (PSF-2.0 allowlisted, duck@0.1.12's bare "BSD" overridden
// per version), run through scripts/check-licenses.mjs with a fake `pnpm licenses list`.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'

const REPO = join(import.meta.dirname, '../../../..')
const GATE = join(REPO, 'scripts/check-licenses.mjs')

function gateWith(answer: Record<string, { name: string; versions: string[] }[]>): { code: number | null; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'license-docx-'))
  try {
    const shim = join(dir, 'pnpm')
    writeFileSync(shim, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(answer)}\nJSON\n`)
    chmodSync(shim, 0o755)
    const r = spawnSync(process.execPath, [GATE], {
      cwd: REPO, encoding: 'utf8', env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
    })
    return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

describe('license decisions for the DOCX reader', () => {
  it('accepts argparse under PSF-2.0', () => {
    const r = gateWith({ 'PSF-2.0': [{ name: 'argparse', versions: ['3.0.5'] }] })
    expect(r.code, r.out).toBe(0)
  })

  it('accepts duck@0.1.12 under its reviewed override', () => {
    const r = gateWith({ BSD: [{ name: 'duck', versions: ['0.1.12'] }] })
    expect(r.code, r.out).toBe(0)
  })

  it('refuses another, unreviewed duck version', () => {
    const r = gateWith({ BSD: [{ name: 'duck', versions: ['0.1.13'] }] })
    expect(r.code, r.out).toBe(1)
    expect(r.out).toMatch(/duck@0\.1\.13 — BSD/)
  })

  it('refuses when the reviewed version sits beside an unreviewed one', () => {
    // pnpm reports one row per package with all its versions. The override must not cover the others.
    const r = gateWith({ BSD: [{ name: 'duck', versions: ['0.1.12', '0.2.0'] }] })
    expect(r.code, r.out).toBe(1)
  })

  it('refuses any other package that says only "BSD"', () => {
    const r = gateWith({ BSD: [{ name: 'some-other-pkg', versions: ['1.0.0'] }] })
    expect(r.code, r.out).toBe(1)
    expect(r.out).toMatch(/some-other-pkg@1\.0\.0 — BSD/)
  })
})
