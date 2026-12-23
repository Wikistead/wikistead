// The committed raw-checksum ledger: databases migrated before checksums ignored comments recorded
// these values, and the runner accepts them only while each still normalizes to its file.
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect } from 'vitest'
import { migrationChecksum, parseLegacyLedger } from '../db/migration-checksum.js'

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '../../../../infra/db/migrations')

describe('the committed legacy checksum ledger', () => {
  const ledger = parseLegacyLedger(readFileSync(join(migrationsDir, 'legacy-checksums.json'), 'utf8'))

  it('covers every migration that existed when checksums stopped counting comments', () => {
    const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && f <= '220_invite_links.sql')
    expect(files.length).toBeGreaterThanOrEqual(215)
    for (const f of files) expect(ledger[f]?.length, `${f} has no legacy entry`).toBeGreaterThan(0)
  })

  it('every entry still normalizes to its file, so recorded databases keep migrating', () => {
    let entries = 0
    for (const [file, list] of Object.entries(ledger)) {
      const v2 = migrationChecksum(readFileSync(join(migrationsDir, file), 'utf8'))
      for (const e of list) {
        entries++
        expect(e.v2, `${file} ${e.raw}`).toBe(v2)
      }
    }
    expect(entries).toBeGreaterThanOrEqual(215)
  })
})
