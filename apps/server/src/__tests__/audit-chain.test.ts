import { describe, it, expect } from 'vitest'
import { linkEntry, verifyAuditChain, computeEntryHash, type AuditEntry, type AuditEntryCore } from '../audit/chain.js'

const core = (seq: number, action: string): AuditEntryCore => ({
  seq, tenantId: 't1', actor: 'user:admin', action, target: `page:${seq}`, at: `2026-06-30T00:0${seq}:00Z`,
})

function buildChain(n: number): AuditEntry[] {
  const out: AuditEntry[] = []
  for (let i = 0; i < n; i++) out.push(linkEntry(out[i - 1] ?? null, core(i, `action.${i}`)))
  return out
}

describe('audit hash chain integrity', () => {
  it('verifies a well-formed chain', () => {
    expect(verifyAuditChain(buildChain(5))).toEqual({ valid: true })
    expect(verifyAuditChain([])).toEqual({ valid: true }) // empty chain is trivially valid
  })

  it('links the first entry from the empty prev hash', () => {
    const c = buildChain(1)
    expect(c[0].prevHash).toBe('')
    expect(c[0].hash).toBe(computeEntryHash('', { seq: 0, tenantId: 't1', actor: 'user:admin', action: 'action.0', target: 'page:0', at: '2026-06-30T00:00:00Z' }))
  })

  it('detects a tampered field', () => {
    const c = buildChain(5)
    c[2] = { ...c[2], actor: 'user:attacker' } // change a field, leave the stored hash
    const v = verifyAuditChain(c)
    expect(v.valid).toBe(false)
    expect(v.brokenAt).toBe(2)
    expect(v.reason).toMatch(/tamper/)
  })

  it('detects a deleted entry', () => {
    const c = buildChain(5)
    c.splice(2, 1) // remove the middle entry
    const v = verifyAuditChain(c)
    expect(v.valid).toBe(false)
    expect(v.brokenAt).toBe(2) // the entry that now follows a gap
  })

  it('detects reordered entries', () => {
    const c = buildChain(5)
    ;[c[1], c[2]] = [c[2], c[1]] // swap two adjacent entries
    expect(verifyAuditChain(c).valid).toBe(false)
  })

  it('detects a re-hashed entry that the next entry does not link to', () => {
    const c = buildChain(5)
    // entry 2 is changed and re-hashed, but entry 3 still links to the old hash
    const tampered = { ...c[2], action: 'forged' }
    c[2] = { ...tampered, hash: computeEntryHash(tampered.prevHash, tampered) }
    const v = verifyAuditChain(c)
    expect(v.valid).toBe(false)
    expect(v.brokenAt).toBe(3) // entry 3's prevHash no longer matches entry 2's new hash
  })
})
