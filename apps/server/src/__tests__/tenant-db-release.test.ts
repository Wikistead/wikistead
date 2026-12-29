// A tenant handle is released more than once in ordinary use: Fastify runs `onError` and then
// `onResponse` for a failed request. By the second time the connection may serve another request.
import { randomUUID } from 'node:crypto'
import type { Tenant } from '@wikistead/types'
import { describe, expect, it } from 'vitest'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { reserveTracked } from '../db/pool.js'

const tenant = (isolation: Tenant['isolation']) => ({ id: `trelease-${randomUUID()}`, isolation }) as Tenant
const session = async (db: TenantDb) => {
  const [row] = await db.sql<[{ pid: number; tenant: string; path: string }]>`
    SELECT pg_backend_pid() AS pid, current_setting('app.tenant_id') AS tenant, current_setting('search_path') AS path`
  return row
}

describe('a connection whose last reset failed', () => {
  it('serves the next workspace from the right schema', async () => {
    const own = await reserveTracked()
    await own`SELECT set_config('search_path', 'ns_other, public', false), set_config('app.tenant_id', 'other', false)`
    const [{ pid }] = await own<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`
    own.release()
    const next = tenant('logical')
    const taken: TenantDb[] = []
    try {
      let mine: Awaited<ReturnType<typeof session>> | undefined
      while (mine?.pid !== pid) {
        expect(taken.length).toBeLessThan(15)
        taken.push(await acquireTenantDb(next))
        mine = await session(taken.at(-1)!)
      }
      expect(mine).toEqual({ pid, tenant: next.id, path: 'public' })
    } finally {
      for (const db of taken) await db.release()
    }
  })
})

describe('releasing a tenant handle twice', () => {
  it.each(['logical', 'namespace'] as const)('leaves the next request on that connection alone (%s)', async (isolation) => {
    const first = await acquireTenantDb(tenant(isolation))
    const { pid } = await session(first)
    await first.release()

    const next = tenant(isolation)
    const taken: TenantDb[] = []
    try {
      let mine: Awaited<ReturnType<typeof session>> | undefined
      while (mine?.pid !== pid) {
        expect(taken.length, 'the connection was handed out again').toBeLessThan(15)
        taken.push(await acquireTenantDb(next))
        mine = await session(taken.at(-1)!)
      }
      expect(mine.tenant).toBe(next.id)
      await first.release()
      expect(await session(taken.at(-1)!)).toEqual(mine)
    } finally {
      for (const db of taken) await db.release()
    }
  })
})
