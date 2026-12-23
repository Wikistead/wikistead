// Checksums for applied migrations. The runner refuses to start when an applied file has changed.
// The v2 scheme hashes the SQL without comments (COMMENT ON included) and with whitespace collapsed,
// so only changes Postgres would see alter the checksum. Raw sha256 values recorded by older databases
// are accepted through infra/db/migrations/legacy-checksums.json.
//
// Only node:crypto and erasable TypeScript: scripts/check-landed-migrations.mjs loads this file with
// Node's type stripping, so the lint and the runner share one implementation.
import { createHash } from 'node:crypto'

/** The prefix that marks a recorded checksum as v2. Raw (legacy) checksums are bare hex. */
export const CHECKSUM_V2_PREFIX = 'v2:'

/** sha256 of the raw bytes: what the runner recorded before v2. */
export function legacyChecksum(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

/** A character that can continue an identifier (Postgres allows `$` and any non-ASCII). */
function isIdentChar(c: string | undefined): boolean {
  return c !== undefined && (/[A-Za-z0-9_$]/.test(c) || c.charCodeAt(0) >= 0x80)
}

const COMMENT_ON = /^\s*COMMENT\s+ON\b/i

const DOLLAR_TAG = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/

/**
 * The SQL with comments removed and whitespace outside literals collapsed to single spaces.
 *
 * Follows Postgres's lexer where it decides what a comment is:
 * - `--` to end of line and nestable block comments each become one space, so `a/* x *\/b` stays two
 *   tokens.
 * - `'...'`, `E'...'` (with backslash escapes) and `"..."` are copied byte for byte.
 * - Dollar-quoted bodies are copied byte for byte: a function body is stored as written, so a comment
 *   inside one is part of what ran.
 * - A whole `COMMENT ON ...;` statement is dropped, as it only sets a catalog description.
 *
 * Unterminated literals and comments run to the end. Postgres rejects them, so no applied migration
 * has one.
 */
export function normalizeSql(sql: string): string {
  let out = ''
  let pendingSpace = false
  // Where the current top-level statement starts in `out`.
  let stmtStart = 0
  const emit = (s: string) => {
    if (pendingSpace && out.length > 0) out += ' '
    pendingSpace = false
    out += s
  }
  const endStatement = () => {
    if (COMMENT_ON.test(out.slice(stmtStart))) {
      out = out.slice(0, stmtStart).trimEnd()
      pendingSpace = out.length > 0
    }
    stmtStart = out.length
  }
  let i = 0
  const n = sql.length
  while (i < n) {
    const c = sql[i]
    const next = sql[i + 1]

    if (c === '-' && next === '-') {
      const end = sql.indexOf('\n', i + 2)
      i = end === -1 ? n : end
      pendingSpace = true
      continue
    }
    if (c === '/' && next === '*') {
      let depth = 1
      let j = i + 2
      while (j < n && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2 }
        else if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2 }
        else j++
      }
      i = j
      pendingSpace = true
      continue
    }
    if (/\s/.test(c)) {
      pendingSpace = true
      i++
      continue
    }
    if (c === "'") {
      // E'...' when the quote follows a lone E (not the tail of a longer identifier).
      const prev = sql[i - 1]
      const escapes = (prev === 'E' || prev === 'e') && !isIdentChar(sql[i - 2])
      let j = i + 1
      while (j < n) {
        if (escapes && sql[j] === '\\') { j += 2; continue }
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") { j += 2; continue }
          break
        }
        j++
      }
      const end = Math.min(j + 1, n)
      // The E prefix was already emitted as part of the preceding token, so append the literal to it.
      emit(sql.slice(i, end))
      i = end
      continue
    }
    if (c === '"') {
      let j = i + 1
      while (j < n) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') { j += 2; continue }
          break
        }
        j++
      }
      const end = Math.min(j + 1, n)
      emit(sql.slice(i, end))
      i = end
      continue
    }
    if (c === '$' && !isIdentChar(sql[i - 1])) {
      const m = DOLLAR_TAG.exec(sql.slice(i, i + 256))
      if (m) {
        const tag = m[0]
        const close = sql.indexOf(tag, i + tag.length)
        const end = close === -1 ? n : close + tag.length
        emit(sql.slice(i, end))
        i = end
        continue
      }
    }
    // Any other character: part of a keyword, identifier, number or operator. Adjacent ones are
    // emitted together, so only whitespace runs and comments are touched.
    emit(c)
    i++
    if (c === ';') endStatement()
  }
  endStatement()
  return out
}

/** The checksum the runner records now: `v2:` + sha256 of the normalized SQL. */
export function migrationChecksum(content: string): string {
  return CHECKSUM_V2_PREFIX + createHash('sha256').update(normalizeSql(content)).digest('hex')
}

/**
 * One text a file had under the legacy scheme: its raw checksum (what a database recorded) and the
 * v2 checksum of the same bytes (what the file must still normalize to for that record to stand).
 */
export interface LegacyChecksumEntry { readonly raw: string; readonly v2: string }

/** filename -> the legacy texts a database may have recorded for that file. */
export type LegacyChecksumLedger = Readonly<Record<string, readonly LegacyChecksumEntry[]>>

/** Parses the ledger file, refusing anything that is not filename -> array of { raw, v2 }. */
export function parseLegacyLedger(text: string): LegacyChecksumLedger {
  const data: unknown = JSON.parse(text)
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error('legacy checksum ledger: expected an object')
  const v2Shape = new RegExp(`^${CHECKSUM_V2_PREFIX}[0-9a-f]{64}$`)
  for (const [file, entries] of Object.entries(data as Record<string, unknown>)) {
    const ok = Array.isArray(entries) && entries.every((e) => {
      const r = e as { raw?: unknown; v2?: unknown } | null
      return r !== null && typeof r === 'object' && typeof r.raw === 'string' && /^[0-9a-f]{64}$/.test(r.raw)
        && typeof r.v2 === 'string' && v2Shape.test(r.v2)
    })
    if (!ok) throw new Error(`legacy checksum ledger: ${file} must map to an array of { raw, v2 } checksums`)
  }
  return data as LegacyChecksumLedger
}

/** The ledger entry for one file's current text. */
export function legacyEntry(content: string): LegacyChecksumEntry {
  return { raw: legacyChecksum(content), v2: migrationChecksum(content) }
}

export type ChecksumVerdict =
  | { kind: 'match' }
  | { kind: 'legacy-match' }
  | { kind: 'mismatch'; expected: string }

/**
 * Whether a recorded checksum still agrees with the file on disk.
 * - A v2 value must equal the v2 checksum of the current content.
 * - A legacy (raw) value equal to the current bytes' sha256 matches: nothing was edited.
 * - Any other legacy value matches only when the ledger lists it for this file and the text it stood
 *   for normalizes to the same SQL as the file does now. A comment or whitespace edit passes. A change
 *   Postgres would see does not, ledger or no ledger.
 */
export function judgeRecordedChecksum(
  file: string,
  recorded: string,
  content: string,
  ledger: LegacyChecksumLedger,
): ChecksumVerdict {
  const current = migrationChecksum(content)
  if (recorded === current) return { kind: 'match' }
  if (!recorded.startsWith(CHECKSUM_V2_PREFIX)) {
    if (recorded === legacyChecksum(content)) return { kind: 'legacy-match' }
    if (ledger[file]?.some((e) => e.raw === recorded && e.v2 === current)) return { kind: 'legacy-match' }
  }
  return { kind: 'mismatch', expected: current }
}
