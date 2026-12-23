#!/usr/bin/env node
// Fails on any third-party image that is `:latest` or untagged: an unpinned image changes version on a pod restart,
// and OpenFGA's migrate init container would apply upstream schema changes at every start.
//
// Checks rendered output (Helm chart defaults and the self-host compose bundle), since an image set
// by a patch or chart value is invisible to a grep. A scan that finds no images fails. A missing `helm` or `docker`
// skips that target by name. Run: pnpm lint:image-pins
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main-module.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { parseAllDocuments } = createRequire(join(root, 'apps/server/package.json'))('yaml')

export const TARGETS = [
  { name: 'Helm chart, default values (rendered)', kind: 'helm', path: 'charts/wikistead', allow: [] },
  // The self-host bundle tags its own images with a release version too, so repeated installs get the same version.
  { name: 'self-host compose bundle (rendered)', kind: 'compose', path: 'deploy/compose/docker-compose.yml', allow: [] },
]

/**
 * What Compose renders from the bundle's own `.env.example`. Its secrets are empty there and required
 * (`${X:?…}`) in the file, so each empty key gets a placeholder. Only the images are checked.
 */
export function composeRenderEnv(envExample) {
  const env = {}
  for (const m of envExample.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)) env[m[1]] = m[2] === '' ? 'pin-check-placeholder' : m[2]
  return env
}

const IMAGE_KEYS = new Set([
  'image',
])

/** Every image reference a document names. */
export function imagesOf(node, out = []) {
  if (Array.isArray(node)) { for (const n of node) imagesOf(n, out); return out }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (IMAGE_KEYS.has(k) && typeof v === 'string') out.push(v)
      else imagesOf(v, out)
    }
  }
  return out
}

/** Pure: why this reference is not pinned, or null when it is. A digest pins it whatever the tag says. */
export function pinProblem(ref) {
  if (/@sha256:[0-9a-f]{64}$/.test(ref)) return null
  const name = ref.slice(ref.lastIndexOf('/') + 1)
  const colon = name.indexOf(':')
  if (colon === -1) return 'no tag (means :latest)'
  return name.slice(colon + 1) === 'latest' ? 'tag is :latest' : null
}

export function audit(docs, allow = []) {
  const refs = docs.flatMap((d) => imagesOf(d))
  const problems = []
  for (const ref of refs) {
    if (allow.some((re) => re.test(ref))) continue
    const why = pinProblem(ref)
    if (why) problems.push(`${ref}: ${why}`)
  }
  return { images: refs.length, problems: [...new Set(problems)] }
}


function render(t) {
  const path = resolve(root, t.path)
  if (!existsSync(path)) return { skipped: `${t.path} is absent` }
  if (t.kind === 'compose') {
    const example = join(dirname(path), '.env.example')
    const env = { ...process.env, ...composeRenderEnv(existsSync(example) ? readFileSync(example, 'utf8') : '') }
    // `--env-file /dev/null`: an operator's own `.env` beside the file must not decide what the check sees.
    const r = spawnSync('docker', ['compose', '-f', path, '--env-file', '/dev/null', 'config', '--format', 'json'], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 })
    if (r.error?.code === 'ENOENT') return { skipped: 'docker is not installed' }
    if (r.status !== 0) throw new Error(`docker compose config ${t.path} failed: ${(r.stderr || '').trim().split('\n').pop()}`)
    return { docs: [JSON.parse(r.stdout)] }
  }
  const [bin, ...args] = renderCommand(t.kind, path)
  const r = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.error?.code === 'ENOENT') return { skipped: `${bin} is not installed` }
  if (r.status !== 0) throw new Error(`${bin} ${args[0]} ${t.path} failed: ${(r.stderr || '').trim().split('\n')[0]}`)
  return { docs: parseAllDocuments(r.stdout).map((d) => d.toJS()).filter((j) => j && typeof j === 'object') }
}

function renderCommand(kind, path) {
  return ['helm', 'template', 'pins', path]
}

export function run(targets = TARGETS, { expectScriptPinSites = false } = {}) {
  const lines = []
  const problems = []
  let images = 0
  let ran = 0
  for (const t of targets) {
    const r = render(t)
    if (r.skipped) { lines.push(`  ${t.name}: skipped (${r.skipped})`); continue }
    const a = audit(r.docs, t.allow)
    ran++
    images += a.images
    problems.push(...a.problems.map((p) => `${t.name}: ${p}`))
    lines.push(`  ${t.name}: ${a.images} image reference(s), ${a.problems.length} unpinned`)
  }
  lines.push(`scanned ${images} image reference(s) across ${ran} of ${targets.length} target(s)`)
  if (ran > 0 && images === 0) problems.push('scanned zero image references; nothing was checked')
  return { ok: problems.length === 0, lines, problems, ran }
}

if (isMainModule(import.meta.url)) {
  let result
  try { result = run() } catch (e) { console.error(`check-image-pins: ${e.message}`); process.exit(1) }
  console.log(result.lines.join('\n'))
  if (!result.ok) { console.error(`check-image-pins: FAILED\n${result.problems.map((p) => `  - ${p}`).join('\n')}`); process.exit(1) }
  console.log('check-image-pins OK')
}
