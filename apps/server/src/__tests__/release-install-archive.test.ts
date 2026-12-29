// The install instructions download files from a GitHub Release. A file they name and the release does not carry
// is a 404 for everybody who follows them, and no build notices. These run the release job's own steps, with a
// stand-in `gh` that records what it is given.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const ROOT = resolve(import.meta.dirname, '../../../..')
const COMPOSE = join(ROOT, 'deploy/compose')
const DOCUMENTS = ['README.md', 'docs/self-hosting.md']
const FILES = ['.env.example', 'Caddyfile', 'docker-compose.yml', 'install.sh']
const { parse } = createRequire(join(ROOT, 'apps/server/package.json'))('yaml') as { parse(s: string): any }

const steps: Array<{ name?: string; run?: string }> = parse(readFileSync(join(ROOT, '.github/workflows/release-images.yml'), 'utf8')).jobs.release.steps
const step = (name: string) => {
  const run = steps.find((s) => s.name === name)?.run
  if (!run) throw new Error(`the release job has no step "${name}"`)
  return run
}

const dirs: string[] = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'wks-archive-'))
  dirs.push(dir)
  return dir
}
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const sh = (script: string, cwd: string, env: Record<string, string> = {}) =>
  execFileSync('bash', ['-c', script], { cwd, encoding: 'utf8', env: { ...process.env, ...env } })

function build(umask = '022') {
  const dir = temp()
  sh(`umask ${umask}\n${step('Build the install archive')}`, ROOT, { RUNNER_TEMP: dir })
  return join(dir, 'wikistead.tar.gz')
}

/** Names the documents download from a release of this repository, with `$f` expanded by the loop before it. */
function releaseDownloads(markdown: string): string[] {
  const names: string[] = []
  let loop: string[] = []
  for (const line of markdown.split('\n')) {
    loop = /\bfor f in ([^;]+);/.exec(line)?.[1]!.trim().split(/\s+/) ?? loop
    for (const m of line.matchAll(/github\.com\/wikistead\/wikistead\/releases\/(?:latest\/download|download\/[^/\s]+)\/([^\s"'`)|]+)/g)) {
      names.push(...(m[1] === '$f' ? loop : [m[1]!]))
    }
  }
  return names
}

// macOS ships another tar. The release job runs on Linux.
const gnuTar = execFileSync('tar', ['--version'], { encoding: 'utf8' }).includes('GNU tar')

describe.skipIf(!gnuTar)('the install files of a release', () => {
  let archive = ''
  let attached: string[] = []

  beforeAll(() => {
    archive = build()
    const runnerTemp = resolve(archive, '..')
    const bin = temp()
    const log = join(bin, 'uploads')
    // An upload of a file that is not there fails, as it does with the real one.
    writeFileSync(join(bin, 'gh'), `#!/bin/bash
[ "$1 $2" = "release upload" ] || exit 0
shift 3
while [ $# -gt 0 ]; do
  case "$1" in --repo) shift 2 ;; --*) shift ;; *) [ -f "$1" ] || exit 1; echo "$1" >> "${log}"; shift ;; esac
done
`)
    chmodSync(join(bin, 'gh'), 0o755)
    sh(step('Create or update the GitHub Release'), ROOT, {
      PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: runnerTemp, GITHUB_REPOSITORY: 'wikistead/wikistead', TAG: 'v0.0.0', GH_TOKEN: 'none',
    })
    attached = readFileSync(log, 'utf8').trim().split('\n').map((f) => basename(f))
  })

  it.each(DOCUMENTS)('%s downloads only files the release job attaches', (document) => {
    const names = releaseDownloads(readFileSync(join(ROOT, document), 'utf8'))
    expect(names.length, 'downloads found in the document').toBeGreaterThan(0)
    expect(names.filter((n) => !attached.includes(n)), `not among ${attached.join(', ')}`).toEqual([])
  })

  it('finds downloads in a loop, in a pipe and at a fixed version', () => {
    const at = 'https://github.com/wikistead/wikistead/releases'
    expect(releaseDownloads(`for f in a.yml b.sh; do\n  curl -O "${at}/latest/download/$f"\ndone\ncurl ${at}/latest/download/c.tar.gz | tar xz\ncurl "${at}/download/v$V/d.tar.gz"`))
      .toEqual(['a.yml', 'b.sh', 'c.tar.gz', 'd.tar.gz'])
  })

  it('still attaches the single files', () => {
    expect(attached).toEqual(expect.arrayContaining(['docker-compose.yml', 'Caddyfile', 'install.sh', 'example.env']))
  })

  it('the archive unpacks to the four files, with install.sh ready to run', () => {
    const dir = temp()
    sh(`tar xz < "${archive}"`, dir)
    expect(readdirSync(dir)).toEqual(['wikistead'])
    expect(readdirSync(join(dir, 'wikistead')).sort()).toEqual([...FILES].sort())
    for (const f of FILES) expect(readFileSync(join(dir, 'wikistead', f)).equals(readFileSync(join(COMPOSE, f))), f).toBe(true)
    expect(statSync(join(dir, 'wikistead/install.sh')).mode & 0o111).toBe(0o111)
  })

  it('is the same bytes whatever the umask of the machine that builds it', () => {
    expect(readFileSync(build('077')).equals(readFileSync(archive))).toBe(true)
  })

  it('unpacked over an install, replaces the four files and leaves everything else as it was', () => {
    const dir = temp()
    const install = join(dir, 'my-wiki')
    mkdirSync(install)
    chmodSync(install, 0o700)
    for (const f of [...FILES, '.env', 'docker-compose.override.yml']) writeFileSync(join(install, f), `mine: ${f}\n`)
    chmodSync(join(install, '.env'), 0o600)
    sh(`tar xz --strip-components=1 < "${archive}"`, install)
    for (const f of FILES) expect(readFileSync(join(install, f)).equals(readFileSync(join(COMPOSE, f))), f).toBe(true)
    for (const f of ['.env', 'docker-compose.override.yml']) expect(readFileSync(join(install, f), 'utf8')).toBe(`mine: ${f}\n`)
    expect(statSync(join(install, '.env')).mode & 0o777).toBe(0o600)
    expect(statSync(install).mode & 0o777).toBe(0o700)
    expect(existsSync(join(install, 'wikistead'))).toBe(false)
  })
})
