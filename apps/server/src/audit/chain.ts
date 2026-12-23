import { createHash } from 'node:crypto'

// Audit-log hash chain. Each entry's hash covers the previous entry's hash plus its own canonical
// fields, so tampering, deletion or reordering is detected by verifyAuditChain. The chain is per
// tenant. Pure (no I/O). Records only actor/action/target/time/seq, never content or secrets.

export interface AuditEntryCore {
  seq: number // monotonic per tenant (ordering + dedup)
  tenantId: string
  actor: string // 'user:<sub>' | 'operator:<id>' | 'system'
  action: string // e.g. 'member.removed'
  target: string // resource ref, e.g. 'page:<id>' ('' when not applicable)
  at: string // ISO 8601 timestamp
  /**
   * What the action changed, as `{field: {from, to}}`. Leave it absent when empty, never `{}`: its presence
   * adds an element to the canonical form, and rows without it must keep hashing as before.
   */
  changes?: Record<string, { from: unknown; to: unknown }>
}

export interface AuditEntry extends AuditEntryCore {
  prevHash: string // hash of the previous entry ('' for the genesis entry)
  hash: string // hash of this entry
}

export const GENESIS_PREV = '' // prevHash of the first entry in a tenant's chain

// Canonical serialization: an array in fixed field order, so the hash is stable across producers.
// `changes` is a seventh element present only when set, so older six-element rows still verify
// (they cannot be re-hashed: the app role may only SELECT and INSERT on `audit_log`). Its keys are
// sorted because JSON.stringify preserves insertion order.
function canonicalChanges(c: Record<string, { from: unknown; to: unknown }>): unknown {
  return Object.keys(c).sort().map((k) => [k, c[k]!.from ?? null, c[k]!.to ?? null])
}

function canonical(e: AuditEntryCore): string {
  const head = [e.seq, e.tenantId, e.actor, e.action, e.target, e.at]
  return JSON.stringify(e.changes ? [...head, canonicalChanges(e.changes)] : head)
}

export function computeEntryHash(prevHash: string, core: AuditEntryCore): string {
  return createHash('sha256').update(prevHash).update('\n').update(canonical(core)).digest('hex')
}

// Link a new entry onto the chain (prev = null for the genesis entry).
export function linkEntry(prev: AuditEntry | null, core: AuditEntryCore): AuditEntry {
  const prevHash = prev ? prev.hash : GENESIS_PREV
  return { ...core, prevHash, hash: computeEntryHash(prevHash, core) }
}

export interface ChainVerdict {
  valid: boolean
  brokenAt?: number // index of the first broken entry
  reason?: string
}

// Verify an ordered chain. A changed field fails the hash check. A deleted or moved entry breaks
// prevHash continuity. Re-forging a whole suffix is only caught by comparing against a separately
// stored anchor hash, which is outside this function.
export function verifyAuditChain(entries: AuditEntry[]): ChainVerdict {
  let prevHash = GENESIS_PREV
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e.prevHash !== prevHash) return { valid: false, brokenAt: i, reason: 'prev_hash discontinuity (deletion/reorder)' }
    if (computeEntryHash(prevHash, e) !== e.hash) return { valid: false, brokenAt: i, reason: 'hash mismatch (tamper)' }
    prevHash = e.hash
  }
  return { valid: true }
}
