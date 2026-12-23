#!/usr/bin/env node
// Check that a built container image carries built output only.
//
//   node scripts/check-image-contents.mjs --app <server|collab|web> --base <base-listing> <image-listing>
//
// Both listings are `tar -t` output. The base is the Dockerfile's `runtime-base` stage. Every path the image adds
// must sit under the application root and be on the allowlist (compiled JS, production dependencies, migrations,
// the authorization model, license files). Common mistakes (source, tests, source maps, docs) are named in the
// failure. A listing with too few paths fails.
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main-module.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// Where each image keeps its own files. Paths are relative to the filesystem root, as `tar -t` prints them.
export const APP_ROOTS = {
  server: ['app/'],
  collab: ['app/'],
  web: ['usr/share/nginx/html/', 'etc/nginx/conf.d/', 'etc/nginx/wikistead/', 'usr/share/licenses/wikistead/'],
}

// The smallest listing that can be a real image of each kind.
export const MIN_PATHS = { server: 500, collab: 200, web: 20 }

const LICENSE_NAME = /^(licen[cs]e|notice|copying|copyright|authors|third[-_]party[-_]notices?)([-_.].*)?$/i
const DOC_EXT = /\.(md|markdown|mdx)$/i
const ALLOWED_HIDDEN_DIRS = new Set(['.bin', '.pnpm'])
const TEST_DIRS = new Set(['__tests__', '__mocks__', '__fixtures__', 'test', 'tests', 'fixtures'])
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/
const SOURCE_FILE = /\.(ts|tsx|mts|cts)$/
const DECLARATION_FILE = /\.d\.[cm]?ts$/
const REPO_DIRS = new Set(['src', 'packages', 'apps', 'deploy', 'docs', 'infra', 'scripts', 'charts', '.github'])
const BUILD_CONFIG = /^(tsconfig[^/]*\.json|vitest\.config\.[^/]+|vite\.config\.[^/]+|Dockerfile|\.dockerignore|turbo\.json|pnpm-workspace\.yaml|pnpm-lock\.yaml)$/

/** Normalise one `tar -t` line: no leading `./` or `/`, directories keep their trailing slash. */
export function normalise(line) {
  return line.trim().replace(/^\.\//, '').replace(/^\/+/, '')
}

export function readListing(text) {
  return text.split('\n').map(normalise).filter((p) => p !== '' && p !== '.' && p !== './')
}

/**
 * The workspace packages an app depends on at run time: its `dependencies` with a `workspace:` range, followed
 * through each package's own `dependencies`. Development dependencies are not followed: they never reach a
 * production install.
 */
export function workspaceClosure(app, repoRoot = REPO_ROOT) {
  const byName = new Map()
  for (const parent of ['apps', 'packages']) {
    const dir = join(repoRoot, parent)
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir)) {
      const pkg = join(dir, entry, 'package.json')
      if (!existsSync(pkg)) continue
      const json = JSON.parse(readFileSync(pkg, 'utf8'))
      if (json.name) byName.set(json.name, json)
    }
  }
  const root = JSON.parse(readFileSync(join(repoRoot, 'apps', app, 'package.json'), 'utf8'))
  const seen = new Set()
  const queue = [root]
  while (queue.length) {
    const pkg = queue.shift()
    for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
      if (!String(range).startsWith('workspace:') || seen.has(name)) continue
      seen.add(name)
      const dep = byName.get(name)
      if (dep) queue.push(dep)
    }
  }
  return seen
}

/**
 * Split a path under an app root into the package it belongs to and the path inside that package.
 * `owner` is `app` for the application itself, the package name for a workspace package, and null for a
 * third-party package.
 */
function locate(rel, scope) {
  const at = rel.lastIndexOf('node_modules/')
  if (at === -1) return { owner: 'app', inner: rel }
  const after = rel.slice(at + 'node_modules/'.length)
  // The project's scope, and any scope whose name extends it, holds this project's own packages.
  const first = after.slice(0, after.indexOf('/') === -1 ? after.length : after.indexOf('/'))
  if (first === scope || first.startsWith(`${scope}-`)) {
    const rest = after.slice(first.length + 1)
    if (rest === '') return { owner: 'scope', inner: '' } // the scope directory itself
    const slash = rest.indexOf('/')
    const name = `${first}/${slash === -1 ? rest : rest.slice(0, slash)}`
    return { owner: name, inner: slash === -1 ? '' : rest.slice(slash + 1) }
  }
  return { owner: null, inner: after }
}

function segmentsOf(path) {
  const isDir = path.endsWith('/')
  const parts = path.split('/').filter(Boolean)
  return { parts, dirs: isDir ? parts : parts.slice(0, -1), base: isDir ? '' : parts[parts.length - 1] ?? '' }
}

/** Problems that apply to every path under an app root, third-party packages included. */
function universalProblem(path) {
  const { dirs, base } = segmentsOf(path)
  if (base.endsWith('.map')) return 'source map'
  if (DECLARATION_FILE.test(base)) return 'type declaration'
  if (DOC_EXT.test(base) && !LICENSE_NAME.test(base)) return 'documentation file'
  const hidden = dirs.find((d) => d.startsWith('.') && !ALLOWED_HIDDEN_DIRS.has(d))
  if (hidden) return `hidden directory ${hidden}`
  return null
}

/** Problems for a path inside the application or one of its workspace packages. */
function ownProblem(inner) {
  const { dirs, base } = segmentsOf(inner)
  // Repository directories are checked at the package root only: inside dist/ a directory is named after the
  // source module it was compiled from (dist/scripts/, dist/deploy/), which is built output.
  const top = dirs[0]
  if (top === 'src' || dirs.includes('src')) return 'source directory'
  if (top && REPO_DIRS.has(top)) return `repository directory ${top}/`
  if (dirs.some((d) => TEST_DIRS.has(d)) || TEST_FILE.test(base)) return 'test file'
  if (SOURCE_FILE.test(base) && !DECLARATION_FILE.test(base)) return 'source file'
  if (BUILD_CONFIG.test(base)) return 'build configuration'
  if (base.startsWith('.')) return 'hidden file'
  return null
}

const DIST = /^dist(\/|$)/
const isLicense = (inner) => !inner.includes('/') && LICENSE_NAME.test(inner)

/** The allowlist for the application's own files, relative to its root. */
function appAllows(app, inner) {
  if (inner === '' || isLicense(inner)) return true
  if (app === 'web') return true // the root is the built site, and the rules above check its contents
  if (inner === 'package.json' || DIST.test(inner)) return true
  if (app === 'server') {
    if (inner === 'build-info.json' || inner === 'model.fga' || inner === 'migrations/') return true
    if (/^migrations\/[^/]+\.sql$/.test(inner) || inner === 'migrations/legacy-checksums.json') return true
  }
  return false
}

/** The allowlist inside a workspace package: its manifest, its compiled output and its license files. */
function packageAllows(inner) {
  return inner === '' || inner === 'package.json' || DIST.test(inner) || isLicense(inner)
}

/**
 * Check one image. Returns `{ judged, added, problems }`, where `problems` lists `path: reason` lines.
 */
export function judgeImage({ app, image, base, closure, scope = '@wikistead' }) {
  const roots = APP_ROOTS[app]
  if (!roots) throw new Error(`check-image-contents: unknown app '${app}' (expected ${Object.keys(APP_ROOTS).join(', ')})`)
  const baseSet = new Set(base.map((p) => p.replace(/\/$/, '')))
  const problems = []
  let judged = 0
  let added = 0
  for (const path of image) {
    const root = roots.find((r) => path.startsWith(r) || `${path}/` === r || path === r)
    const inBase = baseSet.has(path.replace(/\/$/, ''))
    if (!root) {
      if (!inBase) {
        added++
        problems.push(`${path}: outside the application root (${roots.join(', ')})`)
      }
      continue
    }
    if (!inBase) added++
    judged++
    const rel = path.slice(root.length)
    if (rel === '') continue
    const universal = universalProblem(rel)
    if (universal) {
      problems.push(`${path}: ${universal}`)
      continue
    }
    if (app === 'web') {
      // The web root is the built site and nginx's own configuration. Only what the build added is checked.
      if (inBase) continue
      const own = ownProblem(rel)
      if (own) problems.push(`${path}: ${own}`)
      continue
    }
    const { owner, inner } = locate(rel, scope)
    if (owner === null || owner === 'scope') continue // a third-party package: checked by the universal rules only
    // pnpm links the deployed package back into its own store. That link is the application itself.
    if (owner === `${scope}/${app}` && inner === '') continue
    if (owner !== 'app' && !closure.has(owner)) {
      problems.push(`${path}: workspace package ${owner} is not a runtime dependency of ${app}`)
      continue
    }
    const own = ownProblem(inner)
    if (own) {
      problems.push(`${path}: ${own}`)
      continue
    }
    const allowed = owner === 'app' ? appAllows(app, inner) : packageAllows(inner)
    if (!allowed) problems.push(`${path}: not on the allowlist for ${owner === 'app' ? `the ${app} image` : owner}`)
  }
  return { judged, added, problems }
}

function parseArgs(argv) {
  const out = { app: null, base: null, image: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--app') out.app = argv[++i]
    else if (a === '--base') out.base = argv[++i]
    else if (!out.image) out.image = a
    else throw new Error(`check-image-contents: unexpected argument '${a}'`)
  }
  if (!out.app || !out.base || !out.image) {
    throw new Error('usage: check-image-contents.mjs --app <server|collab|web> --base <base-listing> <image-listing>')
  }
  return out
}

if (isMainModule(import.meta.url)) {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(err.message)
    process.exit(2)
  }
  const image = readListing(readFileSync(args.image, 'utf8'))
  const base = readListing(readFileSync(args.base, 'utf8'))
  const closure = args.app === 'web' ? new Set() : workspaceClosure(args.app)
  const { judged, added, problems } = judgeImage({ app: args.app, image, base, closure })
  console.log(`check-image-contents: ${args.app}: ${image.length} path(s) in the image, ${base.length} in its base, ${added} added, ${judged} judged under ${APP_ROOTS[args.app].join(', ')}`)
  if (args.app !== 'web') console.log(`check-image-contents: ${args.app}: runtime workspace packages: ${[...closure].sort().join(', ') || '(none)'}`)
  if (judged < MIN_PATHS[args.app]) {
    console.error(`check-image-contents: ${args.app}: only ${judged} path(s) judged (expected at least ${MIN_PATHS[args.app]}); the listing is not a real image`)
    process.exit(1)
  }
  if (problems.length) {
    for (const p of problems.slice(0, 200)) console.error(`  ${p}`)
    if (problems.length > 200) console.error(`  … and ${problems.length - 200} more`)
    console.error(`check-image-contents: ${args.app}: ${problems.length} path(s) refused`)
    process.exit(1)
  }
  console.log(`check-image-contents: ${args.app}: clean`)
}
