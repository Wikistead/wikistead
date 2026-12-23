#!/usr/bin/env node
// During a rolling update the previous release's pods serve traffic against the new schema, so a migration
// they cannot read (dropped or renamed column, narrowed type, new NOT NULL) causes errors. This flags such
// statements in migrations added since the merge-base with the default branch.
//
// Opt-out: `-- compat: ok, <vX.Y.Z> stopped using it` in or directly above the statement, naming the earlier
// release that stopped using it (the "contract" half of expand/contract).
//
// Run: pnpm lint:migration-compat [<base>]
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isMainModule } from './is-main-module.mjs'
import { defaultBaseRef } from './default-branch.mjs'

export const MIGRATIONS_DIR = 'infra/db/migrations'

const RULES = [
  { name: 'DROP COLUMN', re: /\bDROP\s+COLUMN\b/i },
  { name: 'RENAME COLUMN', re: /\bRENAME\s+COLUMN\b/i },
  { name: 'RENAME TO', re: /\bALTER\s+TABLE\b[^;]*\bRENAME\s+TO\b/i },
  { name: 'DROP TABLE', re: /\bDROP\s+TABLE\b/i },
  { name: 'ALTER COLUMN ... TYPE', re: /\bALTER\s+COLUMN\b[^;]*?\b(?:SET\s+DATA\s+)?TYPE\b/i },
  { name: 'SET NOT NULL', re: /\bSET\s+NOT\s+NULL\b/i },
]

// The release version is required. A bare "ok" does not opt out.
const OPT_OUT = /--\s*compat:\s*ok\b[^\n]*\bv\d+\.\d+\.\d+/i

/** Splits SQL into statements on `;`, keeping each statement's first line number and raw text (comments included). */
function statements(sql) {
  const out = []
  let start = 0
  let line = 1
  let startLine = 1
  let inLine = false
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]
    if (c === '\n') { line++; inLine = false }
    else if (c === '-' && sql[i + 1] === '-') inLine = true
    else if (c === ';' && !inLine) {
      const text = sql.slice(start, i + 1)
      // Report the first non-blank line: the previous `;` sits on startLine, so leading newlines belong to it.
      out.push({ text, line: startLine + (text.match(/^\s*/)[0].match(/\n/g) ?? []).length })
      start = i + 1
      startLine = line
    }
  }
  if (sql.slice(start).trim()) out.push({ text: sql.slice(start), line: startLine })
  return out
}

/** Returns [{ rule, line }] for every breaking statement without an opt-out. Pure, and exported for tests. */
export function findBreaking(sql) {
  const found = []
  for (const st of statements(sql)) {
    const code = st.text.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
    if (OPT_OUT.test(st.text)) continue
    for (const { name, re } of RULES) {
      if (re.test(code)) found.push({ rule: name, line: st.line })
    }
  }
  return found
}

function main() {
  const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim()
  const base = process.argv[2] ?? defaultBaseRef()
  const all = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'))
  if (all.length === 0) {
    console.error(`check-migration-compat: 0 migration(s) found under ${MIGRATIONS_DIR}; the directory is missing.`)
    process.exit(1)
  }
  let fresh = all
  if (base) {
    try {
      const mb = git('merge-base', base, 'HEAD')
      const landed = new Set(git('ls-tree', '-r', '--name-only', mb, '--', MIGRATIONS_DIR).split('\n'))
      fresh = all.filter((f) => !landed.has(`${MIGRATIONS_DIR}/${f}`))
    } catch { /* no common history: treat nothing as landed */ }
  }
  const offenders = []
  for (const f of fresh) {
    for (const hit of findBreaking(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'))) offenders.push({ f, ...hit })
  }
  console.log(`check-migration-compat: ${all.length} migration(s) scanned, ${fresh.length} new on this branch, ${offenders.length} breaking statement(s).`)
  if (offenders.length > 0) {
    for (const o of offenders) console.error(`FAIL: ${MIGRATIONS_DIR}/${o.f}:${o.line} ${o.rule}`)
    console.error('')
    console.error('The previous release still serves traffic while the new schema is live. Expand first (add, keep the old shape);')
    console.error('contract (drop / rename / narrow) in a later release, and mark the statement with')
    console.error('  -- compat: ok, vX.Y.Z stopped using it')
    console.error('naming the earlier release that already stopped using it. See infra/db/migrations/README.md.')
    process.exit(1)
  }
}

if (isMainModule(import.meta.url)) main()
