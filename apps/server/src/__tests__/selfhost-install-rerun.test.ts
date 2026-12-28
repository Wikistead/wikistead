// install.sh run against a stand-in `docker`: the setup token stays in the server log after setup, so
// the script must not print it once the setup page has closed.
import { describe, it, expect, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const COMPOSE = resolve(import.meta.dirname, '../../../../deploy/compose')
const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

// `status` is what the running server answers on /setup/status, or '' when it cannot be asked.
function install(status: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'wks-install-'))
  dirs.push(dir)
  for (const f of ['install.sh', 'docker-compose.yml', 'Caddyfile']) copyFileSync(join(COMPOSE, f), join(dir, f))
  writeFileSync(join(dir, '.env.example'), 'SITE_HOST=localhost\n')
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
case "$*" in
  'compose logs'*) echo 'First-run setup is open: open https://localhost/setup and enter this setup token: TOKEN-123 (printed once)' ;;
  'compose exec'*) ${status ? `echo ${status}` : 'exit 1'} ;;
  'compose ps -q server') echo cid ;;
  inspect*Health*) echo healthy ;;
esac
`)
  chmodSync(join(dir, 'docker'), 0o755)
  return execFileSync('sh', [join(dir, 'install.sh')], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } })
}

describe('install.sh and the setup token', () => {
  it('prints the setup page and token while setup is open', () => {
    const out = install('200')
    expect(out).toContain('https://localhost/setup')
    expect(out).toContain('TOKEN-123')
  })

  it('prints neither once setup is complete', () => {
    const out = install('404')
    expect(out).not.toContain('TOKEN-123')
    expect(out).not.toContain('/setup')
    expect(out).toContain('setup has already been completed')
  })

  it('keeps the token when the server cannot be asked', () => {
    expect(install('')).toContain('TOKEN-123')
  })
})
