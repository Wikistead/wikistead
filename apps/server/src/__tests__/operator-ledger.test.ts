// The operator audit ledger against real Postgres: hash chaining, no access for the tenant app role and
// tamper detection.
import { describe, it, expect, afterAll } from 'vitest'
import postgres from 'postgres'
import { appendOperatorEntry, readOperatorChain, OPERATOR_SCOPE } from '../audit/operator-ledger.js'
import { verifyAuditChain } from '../audit/chain.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!) // operator role (BYPASSRLS)
const appRole = postgres(process.env.DATABASE_URL!) // restricted runtime role

afterAll(async () => { await admin.end(); await appRole.end() })

describe('operator audit ledger', () => {
  it('appends a hash-chained entry in the caller tx and the whole chain verifies', async () => {
    const before = (await readOperatorChain(admin)).entries.length
    const e1 = await admin.begin((tx) => appendOperatorEntry(tx, { actor: 'operator:led-a', action: 'tenant.oidc_recovered', target: 'tenant:led-a', at: '2026-07-02T00:00:00.000Z' }))
    const e2 = await admin.begin((tx) => appendOperatorEntry(tx, { actor: 'operator:led-b', action: 'tenant.oidc_recovered', target: 'tenant:led-b', at: '2026-07-02T00:00:01.000Z' }))
    expect(e2.seq).toBe(e1.seq + 1)
    expect(e2.prevHash).toBe(e1.hash)
    expect(e1.tenantId).toBe(OPERATOR_SCOPE)

    const { entries, verdict } = await readOperatorChain(admin)
    expect(verdict.valid).toBe(true)
    expect(entries.length).toBe(before + 2)
    const a = entries.find((e) => e.actor === 'operator:led-a')!
    expect(a).toMatchObject({ action: 'tenant.oidc_recovered', target: 'tenant:led-a', tenantId: OPERATOR_SCOPE })
    // The row holds only {seq, actor, action, target, at, prevHash, hash}.
    expect(Object.keys(a).sort()).toEqual(['action', 'actor', 'at', 'hash', 'prevHash', 'seq', 'target', 'tenantId'])
  })

  it('the tenant (app) role cannot read the operator ledger (operator-only isolation)', async () => {
    // No grant plus forced RLS with no policy denies the role.
    await expect(appRole`SELECT seq FROM operator_audit_log LIMIT 1`).rejects.toThrow(/permission denied/i)
    await expect(appRole`INSERT INTO operator_audit_log (seq, actor, action, target, at, prev_hash, hash) VALUES (999999, 'x', 'x', '', 'x', '', 'x')`).rejects.toThrow(/permission denied/i)
  })

  it('detects a tampered entry (hash chain integrity)', async () => {
    const { entries } = await readOperatorChain(admin)
    expect(entries.length).toBeGreaterThan(0)
    // Mutate a stored field in-memory (no DB pollution) → the recomputed hash no longer matches.
    const tampered = entries.map((e, i) => (i === entries.length - 1 ? { ...e, action: 'HACKED' } : e))
    expect(verifyAuditChain(tampered).valid).toBe(false)
  })
})
