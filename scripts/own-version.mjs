#!/usr/bin/env node
// Checks that every place in the repository naming the release version agrees with package.json.
//
// `pnpm lint:own-version` fails when anything found differs. Searching instead of keeping a file list
// means new places are covered automatically.
//
// Run: node scripts/own-version.mjs   (check only)
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main-module.mjs'

const V = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?`
// Each expression captures (before)(version). `only` narrows one to the files where the shape is ours.
const SHAPES = [
  { what: 'WIKISTEAD_VERSION', re: new RegExp(String.raw`(\bWIKISTEAD_VERSION(?:=|:-|:\s*)["']?v?)(${V})`, 'g') },
  { what: 'an image of ours', re: new RegExp(String.raw`(wikistead/wikistead-[a-z-]+:v?)(${V})`, 'g') },
  { what: 'our chart', re: new RegExp(String.raw`(charts/wikistead\b.*?--version[ =]v?)(${V})`, 'g') },
  { what: 'a file of a release', re: new RegExp(String.raw`(wikistead/wikistead/(?:v|(?:blob|tree|raw|releases/tag|releases/download)/v))(${V})`, 'gi') },
  { what: 'the chart itself', only: /(^|\/)Chart\.yaml$/, re: new RegExp(String.raw`(^(?:appV|v)ersion:\s*["']?)(${V})`, 'g') },
  { what: 'the API document', only: /(^|\/)openapi\.ya?ml$/, re: new RegExp(String.raw`(^  version:\s*["']?)(${V})`, 'g') },
  { what: 'a name and version pair', re: new RegExp(String.raw`(\bname:\s*["']wikistead["'],\s*version:\s*["'])(${V})`, 'gi') },
]
/** Files that mention versions on purpose: history, and tests with made-up versions. */
const HISTORY = /^CHANGELOG\.md$|(^|\/)__tests__\/|\.test\.[a-z]+$|(^|\/)pnpm-lock\.yaml$/
/** Matches that are not the current release. Each must still exist: see `check`. */
export const NOT_THE_RELEASE = {
  'docs/api/openapi.yaml': 'the version of the API document; the API itself is versioned by its path (/api/v1)',
}

/** All of them: `{ file, line, at, what, version }` (`at` is the version's column). `files` counts what was read. */
export function findOwnVersions(root) {
  const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).split('\0')
  const found = []
  let files = 0
  for (const file of new Set(tracked)) {
    if (!file || HISTORY.test(file) || !existsSync(join(root, file))) continue
    let text
    try { text = readFileSync(join(root, file), 'utf8') } catch { continue } // a symlink to a directory
    if (text.includes('\0')) continue
    files++
    // Most files name neither us nor a version: skip them before the line-by-line search.
    if (!/wikistead|^version:/im.test(text) && !SHAPES.some((s) => s.only?.test(file))) continue
    const shapes = SHAPES.filter((s) => !s.only || s.only.test(file))
    text.split('\n').forEach((l, i) => {
      // 0.0.0 (with or without a suffix) is the placeholder of a build that is not a release.
      for (const s of shapes) for (const m of l.matchAll(s.re)) if (!/^0\.0\.0(?:-|$)/.test(m[2])) found.push({ file, line: i + 1, at: m.index + m[1].length, what: s.what, version: m[2] })
    })
  }
  return { found, files }
}

export const productVersion = (root) => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version

/** The check. Returns the problems and a summary line. */
export function judgeOwnVersions(root) {
  const version = productVersion(root)
  const { found, files } = findOwnVersions(root)
  const judged = found.filter((f) => !(f.file in NOT_THE_RELEASE))
  const problems = judged.filter((f) => f.version !== version).map((f) => `${f.file}:${f.line} says ${f.version} (${f.what}); package.json says ${version}`)
  // Finding nothing means the search itself is broken.
  if (!judged.some((f) => f.what === 'WIKISTEAD_VERSION')) problems.push('found no WIKISTEAD_VERSION default at all: the self-host stack moved, or the search is broken')
  for (const [file, why] of Object.entries(NOT_THE_RELEASE)) {
    if (!found.some((f) => f.file === file)) problems.push(`${file} is excused (${why}) but names no version any more: drop the excuse`)
  }
  return { problems, summary: `${files} file(s) read, ${judged.length} place(s) in ${new Set(judged.map((f) => f.file)).size} file(s) name the release, all judged against ${version}; ${found.length - judged.length} excused by name` }
}

export function reportOwnVersions(root) {
  const { problems, summary } = judgeOwnVersions(root)
  console.log(`own-version: ${summary}.`)
  for (const p of problems) console.error(`FAIL own-version: ${p}`)
  return problems.length === 0
}

if (isMainModule(import.meta.url)) process.exit(reportOwnVersions(join(dirname(fileURLToPath(import.meta.url)), '..')) ? 0 : 1)
