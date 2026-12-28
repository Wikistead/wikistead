// A request holds one connection until it is answered and takes a second one for a transaction. More
// simultaneous writers than there are connections must still all finish.
import type { Tenant } from '@wikistead/types'
import { expect, it } from 'vitest'
import { acquireTenantDb } from '../db/index.js'

it.each(['logical', 'namespace'] as const)('lets 60 requests write at the same time (%s)', async (isolation) => {
  const write = async (n: number) => {
    const id = `twriters-${n}`
    const db = await acquireTenantDb({ id, isolation } as Tenant)
    try {
      await db.sql`SELECT 1`
      return await db.tx(async (sql) => (await sql<{ id: string }[]>`SELECT current_setting('app.tenant_id') AS id`)[0]!.id)
    } finally {
      await db.release()
    }
  }
  const all = Array.from({ length: 60 }, (_, n) => n)
  expect(await Promise.all(all.map(write))).toEqual(all.map((n) => `twriters-${n}`))
}, 15_000)
