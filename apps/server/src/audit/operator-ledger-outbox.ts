import type { Sql, TransactionSql } from 'postgres'
import { appendOperatorEntry } from './operator-ledger.js'

// Queue between the server and the operator ledger. The server has no admin connection, so it inserts
// facts into `operator_ledger_outbox` in the same transaction as the state change, and the daily sweep
// job appends them to the chain. `at` records when the event happened.

export interface QueuedLedgerFact {
  actor: string // 'system:<name>' | 'operator:<id>' (the table's CHECK enforces the shape)
  action: string // an account-deletion fact or the workspace-created fact (the table's CHECK enforces the set)
  target: string // 'account:<uuid>' | 'workspace:<uuid>' (the table's CHECK enforces the shape)
  at?: Date
}

/** Queue one ledger fact in the caller's transaction (the runtime role may only insert). */
export async function enqueueOperatorLedgerFact(tx: TransactionSql, fact: QueuedLedgerFact): Promise<void> {
  await tx`
    INSERT INTO operator_ledger_outbox (actor, action, target, at)
    VALUES (${fact.actor}, ${fact.action}, ${fact.target}, ${(fact.at ?? new Date()).toISOString()})`
}

/**
 * Append every queued fact to the operator chain, oldest first, deleting each row in the same transaction
 * so each is appended exactly once. Safe to run concurrently. Returns how many were appended.
 */
export async function drainOperatorLedgerOutbox(sql: Sql): Promise<number> {
  let appended = 0
  for (;;) {
    const done = await sql.begin(async (tx) => {
      const [row] = await tx<{ id: string; actor: string; action: string; target: string; at: string }[]>`
        SELECT id, actor, action, target, at FROM operator_ledger_outbox ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`
      if (!row) return false
      await appendOperatorEntry(tx, { actor: row.actor, action: row.action, target: row.target, at: row.at, reason: 'maintenance' })
      await tx`DELETE FROM operator_ledger_outbox WHERE id = ${row.id}`
      return true
    })
    if (!done) return appended
    appended += 1
  }
}
