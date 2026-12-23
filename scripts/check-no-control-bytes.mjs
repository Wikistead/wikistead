#!/usr/bin/env node
// No raw control byte in a tracked text file. Run: pnpm lint:no-control-bytes
//
// A single NUL makes git treat a source file as binary, which hides its diff and breaks line-by-line
// merges. Write such bytes as escapes (`\x00`) instead. TAB, LF and CR are allowed. DEL and C1 bytes
// are flagged too. Binary files are skipped by extension, and the skipped extensions are printed.
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')

/** Files whose content is not text. */
const BINARY = ['.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.avif', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.pdf', '.zip', '.gz', '.br', '.mp4', '.webm', '.wasm', '.node', '.keystore', '.jks']

/** Control bytes other than TAB, LF and CR. */
const isControl = (b) => (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) || b === 0x7f || (b >= 0x80 && b <= 0x9f)

const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 64 * 1024 * 1024 })
  .toString('utf8').split('\0').filter(Boolean)

const scanned = []
const offenders = []
for (const rel of tracked) {
  if (BINARY.some((ext) => rel.toLowerCase().endsWith(ext))) continue
  const full = join(root, rel)
  let bytes
  try {
    if (!statSync(full).isFile()) continue
    bytes = readFileSync(full)
  } catch { continue } // a submodule or a path removed since `ls-files` ran
  scanned.push(rel)
  const hits = []
  let line = 1
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a) { line++; continue }
    // Skip whole UTF-8 sequences: their continuation bytes fall in the C1 range.
    if (bytes[i] >= 0xc2) {
      const len = bytes[i] >= 0xf0 ? 4 : bytes[i] >= 0xe0 ? 3 : 2
      i += len - 1
      continue
    }
    if (isControl(bytes[i])) hits.push({ line, byte: bytes[i] })
  }
  if (hits.length) offenders.push({ rel, hits })
}

if (scanned.length < 100) {
  console.error(`FAIL: only ${scanned.length} tracked text file(s) scanned; the file walk is broken`)
  process.exit(1)
}

if (offenders.length) {
  for (const { rel, hits } of offenders) {
    const where = hits.map((h) => `line ${h.line} (0x${h.byte.toString(16).padStart(2, '0')})`).join(', ')
    console.error(`FAIL: raw control byte in ${rel}: ${where}`)
  }
  console.error('')
  console.error('A NUL makes git treat the file as binary, so its diff disappears from review and from')
  console.error('merges. Write the byte as an escape instead (`\\x00` in a template literal or a regex')
  console.error('class); the value is identical and the file stays readable.')
  process.exit(1)
}

console.log(`OK: ${scanned.length} tracked text file(s) scanned, no raw control bytes (binary extensions skipped: ${BINARY.join(' ')}).`)
