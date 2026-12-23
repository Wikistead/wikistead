#!/usr/bin/env node
// No hardcoded English user-facing string in `setError(`/`notify.*(` calls. Run: pnpm lint:no-raw-error-copy
//
// A literal like `setError("Could not load members")` skips i18n and shows English in every locale.
//
// `notify.*(` must never take a string literal. `setError(` may hold a short error code ("weak") that is
// translated at render time, so it is flagged only when the literal contains a space.
//
// Also flags `err.message` / `String(err)` and similar: that text is English from another system. Word
// the failure from its status and problem code (data/problem-message.ts), or mark a read that is never
// shown with `// raw-error-ok: <reason>` on the line or the one above.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main-module.mjs'

export const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..')

export function webFiles(root = REPO) {
  return execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'apps/web/src'],
    { cwd: root, maxBuffer: 16 * 1024 * 1024 },
  )
    .toString('utf8').split('\0')
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
}

// A string literal that is the whole first argument. `notify.error(prefix + "x")` is not matched.
const NOTIFY_RE = /\bnotify\.(success|error|warning|info)\(\s*("[^"]*"|'[^']*')\s*[),]/
const SET_ERROR_RE = /\bsetError\(\s*("[^"]*"|'[^']*')\s*[),]/
// The names an error goes by in this tree (catch bindings, onError parameters).
const ERR_NAME = String.raw`(?:err|e|error|ex|exc|caught|failure|reason|\w+Err|\w+Error)`
const RAW_MESSAGE_RE = new RegExp(String.raw`\b${ERR_NAME}(?:\s+as\s+[\w.<>]+\))?\??\.message\b`)
const RAW_STRING_RE = new RegExp(String.raw`\bString\(\s*${ERR_NAME}\s*\)`)
const MARKER = /\/\/\s*raw-error-ok:\s*(\S.{9,})$/

/** Check one file's text. Returns { offenders: [{ line, text, why }], marked }. */
export function judgeText(text) {
  const lines = text.split('\n')
  const offenders = []
  let marked = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue
    // Only the code part of the line: a trailing `// ...` may quote `err.message` in prose.
    const codePart = line.replace(/\s\/\/.*$/, '')

    const notifyMatch = codePart.match(NOTIFY_RE)
    if (notifyMatch) offenders.push({ line: i + 1, text: trimmed, why: `notify.${notifyMatch[1]}(...) took a literal instead of t(...)` })

    const setErrorMatch = codePart.match(SET_ERROR_RE)
    if (setErrorMatch && /\s/.test(setErrorMatch[1].slice(1, -1))) {
      offenders.push({ line: i + 1, text: trimmed, why: 'setError(...) took prose (a literal with a space) instead of t(...) or an error code' })
    }

    const raw = codePart.match(RAW_MESSAGE_RE) ?? codePart.match(RAW_STRING_RE)
    if (raw) {
      if (MARKER.test(line) || MARKER.test(lines[i - 1] ?? '')) marked++
      else offenders.push({ line: i + 1, text: trimmed, why: `\`${raw[0]}\` reads an error's own text, which is English from another system; word it from its code (problemMessage / notifyProblem), or mark "// raw-error-ok: <reason>" if it is never shown` })
    }
  }
  return { offenders, marked }
}

export function run(root = REPO) {
  const files = webFiles(root)
  const offenders = []
  let marked = 0
  for (const rel of files) {
    const r = judgeText(readFileSync(join(root, rel), 'utf8'))
    marked += r.marked
    for (const o of r.offenders) offenders.push({ rel, ...o })
  }
  const problems = []
  if (files.length < 200) problems.push(`only ${files.length} apps/web/src .ts(x) file(s) scanned; the file walk is broken`)
  return { files: files.length, marked, offenders, problems }
}

if (isMainModule(import.meta.url)) {
  const r = run()
  for (const p of r.problems) console.error(`FAIL: ${p}`)
  if (r.offenders.length) {
    for (const { rel, line, text, why } of r.offenders) {
      console.error(`FAIL: ${rel}:${line}: ${why}`)
      console.error(`  ${text}`)
    }
    console.error('')
    console.error('setError(...)/notify.*(...) must display translated copy (t("...")), never a literal')
    console.error('English string. setError(...) may still hold a short, spaceless code ("weak", "link")')
    console.error('that gets mapped through t(...) at render time (see SetPasswordForm.tsx). An error\'s own')
    console.error('text (err.message, String(err)) is never copy: word it from its code (data/problem-message.ts).')
  }
  if (r.problems.length || r.offenders.length) process.exit(1)
  console.log(`OK: ${r.files} apps/web/src .ts(x) file(s) scanned, no raw-copy setError()/notify.*() call and no raw error text (${r.marked} read(s) marked "raw-error-ok:").`)
}
