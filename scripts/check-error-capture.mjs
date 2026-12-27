#!/usr/bin/env node
// Checks that shipped server code reaches error reporting (packages/hooks/src/error-tracking.ts).
// Run: pnpm lint:error-capture
//
//  1. Every process entrypoint (argv main guard, package.json script, Dockerfile CMD, chart manifest)
//     calls bootErrorTracking().
//  2. Every `Fastify(...)` app uses captureFastifyErrors() or a setErrorHandler that calls captureError.
//  3. No catch block logs a failure and swallows it. A catch is reported if it calls captureError, rethrows,
//     sets process.exitCode, or passes the caught Error (or `{ err }` / `{ error }`) to console.error/warn or
//     a pino `*.log.error|warn`.
//
// Deliberate exceptions: `// error-capture: handled-by <reason>` in or above the catch, or
// `// error-capture: entrypoint-handled-by <reason>` in an entrypoint. Counts below a floor fail.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const PACKAGES = ['apps/server', 'apps/collab']
const FLOOR = { files: 300, catches: 300, entrypoints: 25, fastify: 3 }

const ls = (...paths) =>
  execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...paths], { cwd: root, maxBuffer: 64 * 1024 * 1024 })
    .toString('utf8').split('\0').filter(Boolean)

const isShipped = (f) => f.endsWith('.ts') && !f.endsWith('.d.ts') && !/(^|\/)__tests__\//.test(f) && !/\.test\.ts$/.test(f) && !/\.spec\.ts$/.test(f)
const files = ls(...PACKAGES.map((p) => `${p}/src`)).filter(isShipped).filter((f) => existsSync(join(root, f)))
const read = (f) => readFileSync(join(root, f), 'utf8')

// The reason must be on the waiver's own line, and say something (ten characters at least).
const WAIVER = /\/\/[ \t]*error-capture:[ \t]*handled-by[ \t]+(\S[^\n]{9,})/
// An entrypoint's waiver is its own marker, so a catch waiver elsewhere in the file cannot waive the boot call.
const ENTRY_WAIVER = /\/\/[ \t]*error-capture:[ \t]*entrypoint-handled-by[ \t]+(\S[^\n]{9,})/
const PINO_RECEIVER = /^(req|request|reply|app|fastify|server|instance)\.log$/

// ── 3. catch sites ──────────────────────────────────────────────────────────────────────────────────────────────
const offenders = []
let catchesJudged = 0
let waived = 0

function calleeText(call, src) {
  return call.expression.getText(src).replace(/\?\./g, '.')
}

/** The log level a call is, or null when it is not a log call. */
function logLevel(callee) {
  if (callee === 'console.error') return 'error'
  if (callee === 'console.warn') return 'warn'
  const m = /(?:^|\.)(?:log|logger|Log|LOG)\.(error|fatal|warn)$/.exec(callee)
  if (m) return m[1] === 'warn' ? 'warn' : 'error'
  if (/^(log|logger|warn|logWarn|logError|onError|report)$/.test(callee)) return /error/i.test(callee) ? 'error' : 'other'
  return null
}

function mentions(node, name) {
  if (!name) return false
  let hit = false
  const walk = (n) => {
    if (hit) return
    if (ts.isIdentifier(n) && n.text === name) hit = true
    else ts.forEachChild(n, walk)
  }
  walk(node)
  return hit
}

/** The argument hands the caught Error itself to the logger (bare, cast, or as `{ err }` / `{ error }`). */
function passesError(arg, name) {
  if (!name) return false
  let a = arg
  while (ts.isAsExpression(a) || ts.isParenthesizedExpression(a) || ts.isNonNullExpression(a)) a = a.expression
  if (ts.isIdentifier(a)) return a.text === name
  if (ts.isObjectLiteralExpression(a)) {
    return a.properties.some((p) => {
      if (ts.isShorthandPropertyAssignment(p)) return (p.name.text === 'err' || p.name.text === 'error') && p.name.text === name
      if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && (p.name.text === 'err' || p.name.text === 'error')) return passesError(p.initializer, name)
      return false
    })
  }
  return false
}

function judge(body, name, src, rel, at, waiverText) {
  catchesJudged++
  const logs = []
  let reported = false
  const walk = (n) => {
    if (ts.isThrowStatement(n)) reported = true
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && n.left.getText(src) === 'process.exitCode') reported = true
    if (ts.isCallExpression(n)) {
      const callee = calleeText(n, src)
      if (/(^|\.)captureError$/.test(callee)) reported = true
      const level = logLevel(callee)
      if (level) {
        const tapped =
          (callee === 'console.error' || callee === 'console.warn' || PINO_RECEIVER.test(callee.replace(/\.(error|fatal|warn)$/, ''))) &&
          n.arguments.some((a) => passesError(a, name))
        if (tapped) reported = true
        else if (level === 'error' || n.arguments.some((a) => mentions(a, name))) logs.push(callee)
      }
    }
    ts.forEachChild(n, walk)
  }
  walk(body)
  if (reported || logs.length === 0) return
  if (WAIVER.test(waiverText)) { waived++; return }
  offenders.push(`${rel}:${at}: catch logs (${[...new Set(logs)].join(', ')}) without reporting`)
}

let fastifyApps = 0
const fastifyOffenders = []

for (const rel of files) {
  const text = read(rel)
  const src = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true)
  const lineOf = (pos) => src.getLineAndCharacterOfPosition(pos).line
  const linesBefore = (node) => {
    const l = lineOf(node.getStart(src))
    return text.split('\n').slice(Math.max(0, l - 2), l + 1).join('\n')
  }
  const visit = (n) => {
    if (ts.isCatchClause(n)) {
      const name = n.variableDeclaration && ts.isIdentifier(n.variableDeclaration.name) ? n.variableDeclaration.name.text : null
      judge(n.block, name, src, rel, lineOf(n.getStart(src)) + 1, n.block.getText(src) + '\n' + linesBefore(n))
    } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'catch' && n.arguments.length === 1) {
      const fn = n.arguments[0]
      if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
        const p = fn.parameters[0]
        const name = p && ts.isIdentifier(p.name) ? p.name.text : null
        judge(fn.body, name, src, rel, lineOf(n.expression.name.getStart(src)) + 1, fn.body.getText(src) + '\n' + linesBefore(n.expression.name))
      }
    } else if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'Fastify') {
      fastifyApps++
      const wired = /\bcaptureFastifyErrors\s*\(/.test(text) || (/\bsetErrorHandler\s*\(/.test(text) && /\bcaptureError\s*\(/.test(text))
      if (!wired) fastifyOffenders.push(`${rel}:${lineOf(n.getStart(src)) + 1}: Fastify app without captureFastifyErrors(app)`)
    }
    ts.forEachChild(n, visit)
  }
  visit(src)
}

// ── 1. entrypoints ──────────────────────────────────────────────────────────────────────────────────────────────
const entrypoints = new Map() // rel -> how it was found
const addEntry = (rel, why) => { if (existsSync(join(root, rel)) && isShipped(rel)) entrypoints.set(rel, entrypoints.get(rel) ?? why) }

for (const rel of files) if (/process\.argv\[1\]/.test(read(rel))) addEntry(rel, 'main guard')

const distToSrc = (pkg, dist) => `${pkg}/src/${dist.replace(/^dist\//, '').replace(/\.js$/, '.ts')}`
const pkgJsonMain = (pkg) => {
  try { return JSON.parse(read(`${pkg}/package.json`)).main ?? null } catch { return null }
}
for (const pkg of PACKAGES) {
  const scripts = JSON.parse(read(`${pkg}/package.json`)).scripts ?? {}
  for (const cmd of Object.values(scripts)) {
    for (const m of cmd.matchAll(/\btsx\b[^&|;]*?\s(src\/[\w/.-]+\.ts)/g)) addEntry(`${pkg}/${m[1]}`, `${pkg}/package.json`)
    for (const m of cmd.matchAll(/\bnode\b[^&|;]*?\s(dist\/[\w/.-]+\.js)/g)) addEntry(distToSrc(pkg, m[1]), `${pkg}/package.json`)
  }
}
// A Dockerfile inside a package runs that package. Other Dockerfiles and manifests may run any package's built file,
// except a package's library `main`, which is not a process.
const runners = ls('.').filter((f) => /(^|\/)Dockerfile[^/]*$/.test(f) || (/^(deploy|charts)\//.test(f) && /\.(ya?ml|tpl|sh|txt)$/.test(f)) || /^docker-compose[\w.-]*\.ya?ml$/.test(f))
for (const rel of runners.filter((f) => existsSync(join(root, f)))) {
  const home = PACKAGES.find((p) => rel.startsWith(`${p}/`))
  const text = /Dockerfile/.test(rel) ? read(rel) : read(rel).split('\n').filter((l) => /\bnode\b/.test(l)).join('\n')
  // Matches the shell form, the exec-array form, `CMD [...]` and `kubectl exec ... -- node ...` of a `dist/` script.
  for (const m of text.matchAll(/(?<![\w/])(dist\/[\w/.-]+\.js)/g)) {
    for (const pkg of home ? [home] : PACKAGES) {
      if (pkgJsonMain(pkg) === `./${m[1]}`) continue
      addEntry(distToSrc(pkg, m[1]), rel)
    }
  }
}
if (process.argv.includes('--list')) for (const [rel, why] of [...entrypoints].sort()) console.log(`entrypoint: ${rel}  (${why})`)
// startServer() and runStoreCommand() both call it first.
const BOOTS = /\bbootErrorTracking\s*\(|\bstartServer\s*\(|\brunStoreCommand\s*\(/
const entryOffenders = []
for (const [rel, why] of entrypoints) {
  const text = read(rel)
  if (BOOTS.test(text)) continue
  if (ENTRY_WAIVER.test(text)) { waived++; continue }
  entryOffenders.push(`${rel}: entrypoint (${why}) never calls bootErrorTracking(service)`)
}

// ── result ──────────────────────────────────────────────────────────────────────────────────────────────────────
const counts = `${files.length} file(s), ${catchesJudged} catch site(s), ${entrypoints.size} entrypoint(s), ${fastifyApps} Fastify app(s) judged; ${waived} waived`
const floorFail = Object.entries({ files: files.length, catches: catchesJudged, entrypoints: entrypoints.size, fastify: fastifyApps }).filter(([k, v]) => v < FLOOR[k])
if (floorFail.length) {
  console.error(`FAIL: lint:error-capture walked too little (${floorFail.map(([k, v]) => `${k} ${v} < ${FLOOR[k]}`).join(', ')}); the file walk is broken`)
  console.error(counts)
  process.exit(1)
}
const all = [...entryOffenders, ...fastifyOffenders, ...offenders]
if (all.length) {
  for (const o of all) console.error(`FAIL: ${o}`)
  console.error('')
  console.error('Report it: call bootErrorTracking(service) at an entrypoint, captureFastifyErrors(app) after Fastify(), and in a catch')
  console.error('pass the caught Error itself to console.error / req.log.error({ err }), or call captureError(err, { worker }).')
  console.error('A deliberate non-report says why: `// error-capture: handled-by <reason>`.')
  console.error(counts)
  process.exit(1)
}
console.log(`OK: lint:error-capture — ${counts}; every entrypoint boots error reporting, every Fastify app reports its 5xx, no catch logs and swallows.`)

