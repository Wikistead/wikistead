import type postgres from 'postgres'
import { emit } from '@wikistead/events'
import { linkEntry, verifyAuditChain, type AuditEntry, type AuditEntryCore } from './chain.js'
import { projectTransparency } from './sink.js'

// Operator audit ledger: an append-only, hash-chained record of privileged operator actions
// (break-glass), separate from the tenant audit_log. One global chain, using '@operator' in the
// tenant slot. Written over the admin connection. The tenant `app` role has no access.

export const OPERATOR_SCOPE = '@operator'
// Advisory-lock key that serializes appends, so two concurrent actions cannot read the same tail and
// fork the chain.
export const OPERATOR_CHAIN_LOCK = 179179

export interface OperatorAction {
  actor: string  // 'operator:<id>'
  action: string // e.g. 'tenant.oidc_recovered'
  target: string // e.g. 'tenant:<id>' ('' when not applicable)
  at: string     // ISO 8601 timestamp
  // Disclosure reason shown to the tenant: a fixed enum code, never free text (anything else is
  // normalized to 'unspecified').
  reason?: string
}

// Append one entry in the caller's transaction, so the privileged action and its ledger row commit
// together and an action cannot go unrecorded. Must run on the admin connection.
export async function appendOperatorEntry(tx: postgres.TransactionSql, action: OperatorAction): Promise<AuditEntry> {
  await tx`SELECT pg_advisory_xact_lock(${OPERATOR_CHAIN_LOCK})`
  const [last] = await tx<{ seq: string | number; hash: string }[]>`
    SELECT seq, hash FROM operator_audit_log ORDER BY seq DESC LIMIT 1
  `
  const prevSeq = last ? Number(last.seq) : 0
  const prev = last ? ({ hash: last.hash } as AuditEntry) : null // linkEntry only reads prev.hash
  const core: AuditEntryCore = {
    seq: prevSeq + 1,
    tenantId: OPERATOR_SCOPE,
    actor: action.actor,
    action: action.action,
    target: action.target,
    at: action.at,
  }
  const linked = linkEntry(prev, core)
  await tx`
    INSERT INTO operator_audit_log (seq, actor, action, target, at, prev_hash, hash)
    VALUES (${core.seq}, ${core.actor}, ${core.action}, ${core.target}, ${core.at}, ${linked.prevHash}, ${linked.hash})
  `
  // The transparency projection (when registered) runs in the same transaction, so every
  // break-glass caller discloses without extra code. Only tenant-targeted entries are disclosed, under
  // the operator's pseudonym.
  const disclosedTo = await projectTransparency(tx, action)
  if (disclosedTo) {
    // Emitted only for live appends, never by the backfill. A delivery failure does not affect the
    // ledger transaction.
    emit({ type: 'vendor.access', tenantId: disclosedTo, action: action.action, at: action.at })
  }
  return linked
}

// Read the whole operator chain in seq order and verify it. Runs on the admin connection.
export async function readOperatorChain(sql: postgres.Sql): Promise<{ entries: AuditEntry[]; verdict: ReturnType<typeof verifyAuditChain> }> {
  const rows = await sql<{ seq: string | number; actor: string; action: string; target: string; at: string; prev_hash: string; hash: string }[]>`
    SELECT seq, actor, action, target, at, prev_hash, hash FROM operator_audit_log ORDER BY seq ASC
  `
  const entries: AuditEntry[] = rows.map((r) => ({
    seq: Number(r.seq),
    tenantId: OPERATOR_SCOPE,
    actor: r.actor,
    action: r.action,
    target: r.target,
    at: r.at, // stored as TEXT: the exact string the hash was computed from
    prevHash: r.prev_hash,
    hash: r.hash,
  }))
  return { entries, verdict: verifyAuditChain(entries) }
}
