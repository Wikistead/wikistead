// Removing a member deletes their assignment rows. A grant that cannot be deleted from the store right
// then stays queued, because nothing else would remember it.
import { describe, it, expect, vi } from 'vitest'

const statements: string[] = []
vi.mock('../db/pool.js', () => ({
  pool: async (s: TemplateStringsArray) => { statements.push(`pool ${s.join('?').trim()}`); return [] },
}))

// The suite's setup files have already loaded the real modules.
vi.resetModules()
const { sweepMemberDirectGrants } = await import('../auth/member-removal.js')

const grant = { user: 'user:u1', relation: 'space_creator', object: 'tenant:t1' }
const fga = (write: () => Promise<unknown>) => ({
  read: async ({ object }: { object: string }) => ({ tuples: object === 'tenant:' ? [{ key: grant }] : [] }),
  write,
}) as never
const tag = (s: unknown) => {
  if (Array.isArray(s) && 'raw' in s) statements.push((s as string[]).join('?').trim().replace(/\s+/g, ' '))
  return Promise.resolve([])
}
const db = { sql: tag, tx: async (fn: (tx: unknown) => Promise<unknown>) => { statements.push('BEGIN'); await fn(tag); statements.push('COMMIT') } } as never
const sweep = (store: never) => sweepMemberDirectGrants(db, store, {} as never, { tenantId: 't1', sub: 'u1' })
const dequeued = () => statements.some((s) => s.startsWith('pool DELETE FROM fga_tuple_outbox'))

describe('removing a member', () => {
  it('queues the deletes in the transaction that drops the assignment rows', async () => {
    statements.length = 0
    await sweep(fga(async () => { throw new Error('connect ECONNREFUSED') }))
    const at = (start: string) => statements.findIndex((s) => s.startsWith(start))
    expect(at('BEGIN')).toBeLessThan(at('DELETE FROM role_assignments'))
    expect(at('INSERT INTO fga_tuple_outbox')).toBeGreaterThan(at('DELETE FROM role_assignments'))
    expect(at('INSERT INTO fga_tuple_outbox')).toBeLessThan(at('COMMIT'))
    expect(dequeued(), 'a delete that failed stays queued').toBe(false)
  })

  it('takes the entry off the queue once the store has deleted the grant', async () => {
    statements.length = 0
    await sweep(fga(async () => ({})))
    expect(dequeued()).toBe(true)
  })
})
