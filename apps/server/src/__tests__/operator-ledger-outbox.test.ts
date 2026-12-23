// The queue between the serving process and the operator ledger (migration 179), real Postgres.
// The serving process (app role) queues a fact inside its own transaction. The admin connection drains it onto the chain.
import { describe, it, expect, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { drainOperatorLedgerOutbox, enqueueOperatorLedgerFact } from '../audit/operator-ledger-outbox.js'
import { readOperatorChain } from '../audit/operator-ledger.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const app = postgres(process.env.DATABASE_URL!)
afterAll(async () => { await admin.end(); await app.end() })

describe('operator ledger outbox', () => {
  it('a queued fact is appended once, with the time of the event, and the chain verifies', async () => {
    const id = randomUUID(); const at = new Date('2026-12-01T10:00:00.000Z')
    await app.begin((tx) => enqueueOperatorLedgerFact(tx, { actor: 'system:test', action: 'account.erased', target: `account:${id}`, at }))
    expect(await admin`SELECT 1 FROM operator_audit_log WHERE target = ${`account:${id}`}`).toHaveLength(0) // queued, not yet on the chain
    expect(await drainOperatorLedgerOutbox(admin)).toBeGreaterThanOrEqual(1)
    const rows = await admin`SELECT actor, action, at FROM operator_audit_log WHERE target = ${`account:${id}`}`
    expect(rows).toEqual([{ actor: 'system:test', action: 'account.erased', at: at.toISOString() }])
    expect(await drainOperatorLedgerOutbox(admin)).toBe(0)
    expect(await admin`SELECT 1 FROM operator_audit_log WHERE target = ${`account:${id}`}`).toHaveLength(1)
    expect((await readOperatorChain(admin)).verdict.valid).toBe(true)
  })

  it('a queued fact whose transaction rolls back is never recorded (both or neither)', async () => {
    const id = randomUUID()
    await expect(app.begin(async (tx) => {
      await enqueueOperatorLedgerFact(tx, { actor: 'system:test', action: 'account.erased', target: `account:${id}` })
      throw new Error('the state change failed')
    })).rejects.toThrow('the state change failed')
    await drainOperatorLedgerOutbox(admin)
    expect(await admin`SELECT 1 FROM operator_audit_log WHERE target = ${`account:${id}`}`).toHaveLength(0)
  })
})
