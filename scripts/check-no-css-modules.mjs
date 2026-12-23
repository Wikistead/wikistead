#!/usr/bin/env node
// The web UI is styled with Tailwind v4 and the @theme token map. Fail on any *.module.css under
// apps/web/src. Run: pnpm lint:no-css-modules
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const SCAN = join(root, 'apps', 'web', 'src')

let scanned = 0

function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else { scanned++; if (entry.endsWith('.module.css')) out.push(full) }
  }
  return out
}

const offenders = walk(SCAN)
if (scanned === 0) {
  console.error(`FAIL: nothing was scanned under ${SCAN.replace(root, '')}.`)
  process.exit(1)
}
if (offenders.length > 0) {
  for (const f of offenders) console.error(`FAIL: CSS Module found: ${f.replace(root, '')}`)
  console.error('The web UI uses Tailwind only. Convert it to Tailwind utilities.')
  process.exit(1)
} else {
  console.log(`OK: ${scanned} file(s) under apps/web/src scanned, no *.module.css (Tailwind-only).`)
}
