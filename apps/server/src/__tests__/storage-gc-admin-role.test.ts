// With DATABASE_ADMIN_URL falling back to the 'app' role, FORCE RLS returns no rows and storage:gc would
// quietly reclaim nothing.
import { describe, it, expect } from 'vitest'
import { pool } from '../db/pool.js'
import { runStorageGc } from '../scripts/storage-gc.js'

describe('runStorageGc refuses a non-privileged "admin" connection', () => {
  it('throws rather than silently reclaiming nothing', async () => {
    const realAdminUrl = process.env.DATABASE_ADMIN_URL
    process.env.DATABASE_ADMIN_URL = process.env.DATABASE_URL // simulate the fallback-to-app-role bug
    try {
      await expect(runStorageGc()).rejects.toThrow(/does not bypass row-level security/)
      // Without assertBypassesRls in scripts/storage-gc.ts, every query would return zero rows and the
      // call would resolve instead of throwing.
    } finally {
      process.env.DATABASE_ADMIN_URL = realAdminUrl
      await pool.end()
    }
  }, 15_000)
})
