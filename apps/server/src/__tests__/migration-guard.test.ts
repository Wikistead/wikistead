// Without the guard, replacing only the image boots fine and fails on the first request that touches a
// new column.
import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { pool } from '../db/pool.js'
import { appliedFromDb, judgeMigrations, pendingMigrations, shippedFromTree } from '../db/migration-guard.js'

describe('the migration guard', () => {
  it('pending is the shipped SQL the ledger lacks, in apply order', () => {
    expect(pendingMigrations(['002_b.sql', '001_a.sql', 'README.md'], new Set(['001_a.sql']))).toEqual(['002_b.sql'])
    expect(pendingMigrations(['001_a.sql'], new Set(['001_a.sql']))).toEqual([])
  })

  it('a migrated database and the shipped tree agree: fresh', async () => {
    const tree = shippedFromTree(fileURLToPath(new URL('..', import.meta.url)), process.env)
    expect(tree.kind).toBe('found')
    if (tree.kind !== 'found') return
    const shipped = await tree.list()
    expect(shipped.length, 'the resolver found a directory with no SQL in it').toBeGreaterThan(100)
    const verdict = await judgeMigrations({ shipped: tree.list, applied: () => appliedFromDb(pool) })
    expect(verdict).toEqual({ kind: 'fresh' })

    // One shipped file the ledger does not have.
    const planted = await judgeMigrations({
      shipped: async () => [...shipped, '999_not_yet_applied.sql'],
      applied: () => appliedFromDb(pool),
    })
    expect(planted).toEqual({ kind: 'pending', files: ['999_not_yet_applied.sql'] })
  })

  it('a database with no ledger is a database nobody migrated', async () => {
    const verdict = await judgeMigrations({ shipped: async () => ['001_a.sql'], applied: async () => null })
    expect(verdict).toEqual({ kind: 'no-ledger' })
    // A missing table (42P01) reads as null.
    const missing = await appliedFromDb(pool)
    expect(missing).not.toBeNull() // the test database is migrated
  })
})
