// Audit-ledger expectations: n rows when an audit sink is registered (registerAuditSink), zero when
// none is.
import { expect } from 'vitest'
import type { Sql } from 'postgres'
import { auditLedgerRegistered } from '../../audit/sink.js'

type LedgerDrain = (sql: Sql, tenantId: string) => Promise<void>
/** Whoever registers an audit sink for the suite also stores its outbox drain (one tenant) here. */
const LEDGER_DRAIN = Symbol.for('wikistead.test.auditLedgerDrain')

/** Drains the audit outbox for `tenantId` when a ledger is registered. */
export async function drainLedgerFor(sql: Sql, tenantId: string): Promise<void> {
  if (!auditLedgerRegistered()) return
  const ledgerDrain = (globalThis as Record<symbol, LedgerDrain | undefined>)[LEDGER_DRAIN]
  if (!ledgerDrain) throw new Error('an audit sink is registered, but no ledger drain was stored')
  await ledgerDrain(sql, tenantId)
}

/** The row count an audited operation should produce. */
export function ledgerRows(n: number): number {
  return auditLedgerRegistered() ? n : 0
}

/**
 * Asserts `count()` is `n` with a ledger and 0 without. `count` is a closure because callers filter
 * differently.
 */
export async function expectLedger(count: () => Promise<number>, n: number, what: string): Promise<void> {
  expect(await count(), `${what} (ledger ${auditLedgerRegistered() ? 'registered: expected ' + n : 'not registered: expected 0'})`).toBe(ledgerRows(n))
}

/**
 * At least `n` with a ledger, exactly 0 without. For operations whose exact event count is not the
 * subject of the test.
 */
export async function expectLedgerAtLeast(count: () => Promise<number>, n: number, what: string): Promise<void> {
  const got = await count()
  if (auditLedgerRegistered()) expect(got, what).toBeGreaterThanOrEqual(n)
  else expect(got, `${what} (no ledger registered)`).toBe(0)
}
