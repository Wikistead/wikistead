#!/usr/bin/env node
// No plaintext credential in the deploy manifests or Helm chart. A committed credential stays in git
// history and has to be rotated, so this fails before the commit. It matches key shapes whose value
// must not be inline. Grepping for secret-looking strings would flag every example.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const SCAN_ROOTS = [join(root, 'deploy'), join(root, 'charts')].filter((d) => existsSync(d))

/**
 * Suffixes of environment variable names whose value is a credential. These must use
 * `valueFrom: { secretKeyRef: … }` instead of `value:`.
 */
const SECRET_SUFFIXES = ['_PASSWORD', '_SECRET', '_KEY', '_TOKEN', '_URI', '_DSN', '_CREDENTIALS']

/** Known committed plaintext, each with the reason it may stay. Currently empty. */
const KNOWN = {
}

/** `${NAME}` or `${NAME:?message}` / `${NAME?message}`, a value Compose takes from `.env`, never a default. */
function isComposeReference(value) {
  return /^\$\{[A-Z_][A-Z0-9_]*(:?\?[^}]*)?\}$/.test(value)
}

function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules') continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (/\.ya?ml$/.test(entry)) out.push(full)
  }
  return out
}

const offenders = []
const seen = new Set()
const files = SCAN_ROOTS.flatMap((d) => walk(d))
if (files.length === 0) { console.error('check-deploy-secrets: walked 0 files; nothing to check'); process.exit(1) }
let scanned = 0
for (const file of files) {
  scanned++
  const rel = relative(root, file).replace(/^deploy\//, '')
  const src = readFileSync(file, 'utf8')
  // Match `{ name: X, value: … }` on one line, and `- name: X` / `value: …` across two.
  // `valueFrom:` on the next line clears the carried name.
  let carried = null
  for (const line of src.split('\n')) {
    if (/^\s*#/.test(line)) continue
    // Helm `{{ … }}` and Kubernetes `$(VAR)` expressions are not literals.
    const templated = /\{\{|\$\(/.test(line)
    const flagAlways = (name) => {
      if (templated) return
      const key = `${rel}:${name}`
      if (seen.has(key)) return
      seen.add(key)
      if (!(key in KNOWN)) offenders.push(key)
    }
    const flag = (name) => {
      if (!SECRET_SUFFIXES.some((s) => name.endsWith(s))) return
      flagAlways(name)
    }
    // Compose `environment:` mapping, `GUEST_TOKEN_SECRET: <value>`. Empty values and pure variable
    // references are not literals. URIs are handled by the userinfo check below.
    const mapping = /^\s+([A-Z][A-Z0-9_]*):\s*(\S.*?)\s*$/.exec(line)
    if (mapping && !mapping[2].includes('://') && !isComposeReference(mapping[2].replace(/^(['"])(.*)\1$/, '$2')) && mapping[2] !== '""') {
      flag(mapping[1])
    }
    const inline = /name:\s*([A-Z][A-Z0-9_]*)\s*,\s*value:\s*\S/.exec(line)
    if (inline) { flag(inline[1]); carried = null; continue }
    const nameOnly = /-\s*name:\s*([A-Z][A-Z0-9_]*)\s*$/.exec(line)
    if (nameOnly) { carried = nameOnly[1]; continue }
    if (carried && /^\s*value:\s*\S/.test(line)) flag(carried)
    carried = null

    // Kustomize generator literals (`- some-key=value`) are plaintext in git. Keys are lower-dashed,
    // so the suffix match is case-insensitive.
    const literal = /^\s*-\s*([A-Za-z][A-Za-z0-9_.-]*)=(\S)/.exec(line)
    if (literal && SECRET_SUFFIXES.some((s) => literal[1].toUpperCase().replaceAll('-', '_').endsWith(s))) {
      flagAlways(literal[1])
    }

    // A URI with a password in its userinfo is a credential whatever its key is called.
    const userinfo = /[a-z][a-z0-9+.-]*:\/\/[^/\s:@'"]+:([^/\s@'"]+)@/.exec(line)
    // A password that is a bare or required Compose variable (`${X}`, `${X:?msg}`) comes from `.env`, while
    // a `${X:-literal}` default is still a literal.
    if (userinfo && !isComposeReference(userinfo[1])) {
      const named = /(?:name:\s*|-\s*)([A-Za-z][A-Za-z0-9_.-]*)[=:]/.exec(line)
      flagAlways(named ? named[1] : 'uri-with-userinfo')
    }
  }
}

// KNOWN entries for plaintext that is no longer present must be removed.
const stale = Object.keys(KNOWN).filter((k) => !seen.has(k))

if (offenders.length > 0 || stale.length > 0) {
  for (const o of offenders) {
    console.error(`FAIL: a credential is inline in the manifest: ${o}`)
  }
  for (const s of stale) {
    console.error(`FAIL: the allowlist names plaintext that is gone; delete the line: ${s}`)
  }
  if (offenders.length > 0) {
    console.error('')
    console.error('Use `valueFrom: { secretKeyRef: … }` and supply the Secret from your secret store.')
    console.error('A plaintext credential committed once stays in the history and has to')
    console.error('be rotated rather than deleted, which is why this fails before the commit rather than after.')
  }
  process.exit(1)
}

console.log(
  `OK: no plaintext credentials in ${SCAN_ROOTS.map((d) => `${d.split('/').pop()}/`).join(' + ')} ` +
  `(${scanned} file(s) read, ${seen.size} secret-shaped inline values, ${Object.keys(KNOWN).length} on the ledger)`,
)
