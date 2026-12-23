#!/usr/bin/env node
// Fails if this branch modifies, renames or deletes a migration that already exists at the merge-base
// with the default branch. migrate.ts would only notice later, with a checksum mismatch on every other database.
// New migrations are unrestricted. Renames fail too, because schema_migrations is keyed on filename.
// Comment and whitespace edits are allowed: the checksum ignores them (db/migration-checksum.ts).
// The legacy-checksum ledger may only grow, and each entry must still match its file's SQL.
//
// Run: pnpm lint:landed-migrations [<base>]   (defaults to the default branch, see default-branch.mjs)
import { execFileSync } from 'node:child_process'
import { defaultBaseRef } from './default-branch.mjs'
import { migrationChecksum, parseLegacyLedger } from '../apps/server/src/db/migration-checksum.ts'

const MIGRATIONS_DIR = 'infra/db/migrations'
const LEDGER = `${MIGRATIONS_DIR}/legacy-checksums.json`

const base = process.argv[2] ?? defaultBaseRef()

if (base === null) {
  // No default branch ref (e.g. a shallow clone): nothing to compare against.
  console.log('check-landed-migrations: no default branch ref found to compare against; skipping.')
  process.exit(0)
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).trim()
}
/** A file's content at a commit, or null when it is not there. Untrimmed: the bytes are hashed. */
function show(rev, path) {
  try {
    return execFileSync('git', ['show', `${rev}:${path}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 })
  } catch {
    return null
  }
}

let mergeBase
try {
  mergeBase = git('merge-base', base, 'HEAD')
} catch {
  console.log(`check-landed-migrations: no common history with ${base}; skipping.`)
  process.exit(0)
}

// Migrations that existed where this branch diverged.
const landedFiles = new Set(
  git('ls-tree', '-r', '--name-only', mergeBase, '--', MIGRATIONS_DIR)
    .split('\n')
    .filter((f) => f.endsWith('.sql')),
)

if (landedFiles.size === 0) {
  console.error(`check-landed-migrations: 0 landed migration(s) found under ${MIGRATIONS_DIR} at ${mergeBase.slice(0, 8)}; the directory is missing.`)
  process.exit(1)
}

// `-M` (default) detects renames, and status lines look like "M\tpath", "D\tpath", or "R100\told\tnew".
const diffOut = git('diff', '--name-status', `${mergeBase}...HEAD`, '--', MIGRATIONS_DIR)
const offenders = []
const commentOnly = []
if (diffOut) {
  for (const line of diffOut.split('\n')) {
    const [statusRaw, ...paths] = line.split('\t')
    const status = statusRaw[0]
    if (status === 'A') continue
    if (status === 'M') {
      const [path] = paths
      if (!landedFiles.has(path)) continue
      const before = show(mergeBase, path)
      const after = show('HEAD', path)
      if (before !== null && after !== null && migrationChecksum(before) === migrationChecksum(after)) commentOnly.push(path)
      else offenders.push({ path, kind: 'modified: the SQL changed, not only comments or whitespace' })
    } else if (status === 'D' || status === 'T') {
      const [path] = paths
      if (landedFiles.has(path)) offenders.push({ path, kind: status === 'D' ? 'deleted' : 'type changed' })
    } else if (status === 'R') {
      const [oldPath, newPath] = paths
      // Report a rename under the old name, which is what schema_migrations recorded.
      if (landedFiles.has(oldPath)) offenders.push({ path: oldPath, kind: `renamed to ${newPath}` })
    }
  }
}

// The ledger: every raw value listed at the merge-base is still listed, and every listed entry still
// normalizes to its file's SQL at HEAD.
const ledgerProblems = []
const ledgerBefore = show(mergeBase, LEDGER)
const ledgerAfter = show('HEAD', LEDGER)
let ledgerEntries = 0
if (ledgerBefore !== null || ledgerAfter !== null) {
  let before = {}
  let after = {}
  try {
    before = ledgerBefore === null ? {} : parseLegacyLedger(ledgerBefore)
    after = ledgerAfter === null ? {} : parseLegacyLedger(ledgerAfter)
  } catch (e) {
    ledgerProblems.push(`${LEDGER}: ${e.message}`)
  }
  for (const [file, entries] of Object.entries(before)) {
    for (const { raw } of entries) {
      if (!after[file]?.some((x) => x.raw === raw)) ledgerProblems.push(`${LEDGER}: ${file} lost legacy checksum ${raw.slice(0, 12)}`)
    }
  }
  for (const [file, entries] of Object.entries(after)) {
    const content = show('HEAD', `${MIGRATIONS_DIR}/${file}`)
    for (const e of entries) {
      ledgerEntries++
      if (content === null) { ledgerProblems.push(`${LEDGER}: ${file} is listed but not in the tree`); break }
      if (e.v2 !== migrationChecksum(content)) ledgerProblems.push(`${LEDGER}: ${file} entry ${e.raw.slice(0, 12)} no longer normalizes to the file's SQL`)
    }
  }
}

console.log(`check-landed-migrations: ${landedFiles.size} landed migration(s) at ${mergeBase.slice(0, 8)}, ${offenders.length} touched by this branch, ${commentOnly.length} with comment or whitespace edits only, ${ledgerEntries} legacy checksum entr${ledgerEntries === 1 ? 'y' : 'ies'} checked.`)
for (const path of commentOnly) console.log(`  comment/whitespace only: ${path}`)

if (ledgerProblems.length > 0) {
  for (const p of ledgerProblems) console.error(`FAIL: ${p}`)
  console.error('')
  console.error('Databases that recorded these raw checksums would stop migrating. Restore the ledger entries.')
  process.exit(1)
}

if (offenders.length > 0) {
  for (const { path, kind } of offenders) console.error(`FAIL: ${path} (${kind})`)
  console.error('')
  console.error('An applied migration may only change in comments and whitespace, and may not be renamed or deleted.')
  console.error('Add a new migration file for this change instead.')
  process.exit(1)
}
