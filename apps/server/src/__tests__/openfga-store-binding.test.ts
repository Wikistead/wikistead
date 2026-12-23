// The binding is read before any tenant is set. RLS would hide the row and make it look like no store had
// ever existed.

import { describe, it, expect, afterEach } from 'vitest'
import { pool } from '../db/pool.js'

afterEach(async () => {
  await pool`DELETE FROM openfga_store_binding`.catch(() => {})
})

describe('the openfga_store_binding table', () => {
  it('is readable and writable on the bare pool with no tenant context set', async () => {
    // The runtime role with no app.tenant_id, as resolution runs.
    await pool`INSERT INTO openfga_store_binding (store_id) VALUES ('store-binding-test')`
    const rows = await pool<{ store_id: string }[]>`SELECT store_id FROM openfga_store_binding`
    expect(rows, 'the row is readable without tenant context').toHaveLength(1)
    expect(rows[0]!.store_id).toBe('store-binding-test')
  })

  it('allows only a single row', async () => {
    await pool`INSERT INTO openfga_store_binding (id, store_id) VALUES ('singleton', 'store-a')`
    await expect(
      pool`INSERT INTO openfga_store_binding (id, store_id) VALUES ('another-id', 'store-b')`,
    ).rejects.toThrow()
  })

  it('the same row can be updated (the rotate path) and deleted (the forget command)', async () => {
    await pool`INSERT INTO openfga_store_binding (store_id) VALUES ('store-before-rotate')`
    await pool`UPDATE openfga_store_binding SET store_id = 'store-after-rotate' WHERE id = 'singleton'`
    const [row] = await pool<{ store_id: string }[]>`SELECT store_id FROM openfga_store_binding`
    expect(row?.store_id).toBe('store-after-rotate')

    await pool`DELETE FROM openfga_store_binding WHERE id = 'singleton'`
    const afterDelete = await pool`SELECT 1 FROM openfga_store_binding`
    expect(afterDelete).toHaveLength(0)
  })
})
