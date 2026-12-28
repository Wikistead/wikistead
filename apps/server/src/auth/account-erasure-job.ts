import { captureError } from '@wikistead/hooks'
// The hard-delete job: erases members whose thirty-day grace has passed, and replays the erasure
// journal after a database restore. For each person it takes a per-person advisory lock, re-checks
// the row and the guards, writes the journal entry ahead, then erases. The pass is safe to repeat
// and to run on several replicas.
import { mayDoExternalWork } from '../site-gate.js'
import type { OpenFgaClient } from '@openfga/sdk'
import type { Tenant } from '@wikistead/types'
import { runInAuthzScope, SYSTEM_SCOPE } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { registry, acquireTenantDb, listActiveTenantIds, type TenantDb } from '../db/index.js'
import type { SearchDriver } from '../search/index.js'
import type { StorageDriver } from '../storage/index.js'
import { enqueueEmailOutbox } from '../email/outbox.js'
import { ACCOUNT_DELETION_BLOCKED_SOLE_ADMIN_CLASS, ACCOUNT_DELETION_BLOCKED_SOLE_MEMBER_CLASS, ACCOUNT_DELETION_BLOCKED_ADMIN_NOTICE_CLASS } from '../email/account-deletion-classes.js'
import { eraseMember, retryIncompleteErasures, newTombstone, ErasureRefusedError } from './account-erasure.js'
import { deletionGuard, erasureLockKey } from './account-deletion.js'
import { beforeErasure } from './account-deletion-hooks.js'
import { auditIfEntitled } from '../audit/sink.js'
import { purgeExpiredSessions } from './session.js'
import {
  newJournalEntry, writeJournalEntry, forgetJournalEntriesFor, listJournal, memberIdHash, pruneJournal,
} from './erasure-journal.js'

export interface ErasureJobDeps { fga: OpenFgaClient; searchDriver: SearchDriver; storage: StorageDriver }

export interface ErasurePassReport {
  /** People erased on this pass. */
  erased: number
  /** People whose guard failed. Their request stands and they were mailed. */
  blocked: number
  /** People another runner held, or whose row changed under us. */
  skipped: number
  /** People whose erasure failed (storage or database). Retried next pass. */
  failed: number
  /** Earlier erasures whose cleanup this pass confirmed. */
  retried: number
  /** Expired member sessions this pass deleted. */
  sessionsPurged: number
}

type Log = (msg: string, extra?: Record<string, unknown>) => void
const defaultLog: Log = (msg, extra) => console.log(`[account-erasure-job] ${msg}`, extra ?? '')

/** One pass over every active workspace. Safe to run at any time, any number of times, on any replica. */
export async function runAccountErasurePass(
  deps: ErasureJobDeps,
  opts: { log?: Log; /** Restrict the pass to these workspaces (tests). The worker passes nothing. */ tenantIds?: string[] } = {},
): Promise<ErasurePassReport> {
  const log = opts.log ?? defaultLog
  const report: ErasurePassReport = { erased: 0, blocked: 0, skipped: 0, failed: 0, retried: 0, sessionsPurged: 0 }
  const tenants = (await listActiveTenantIds(pool)).filter(({ id }) => !opts.tenantIds || opts.tenantIds.includes(id))
  for (const { id } of tenants) {
    const tenant = await registry.findById(id)
    if (!tenant) continue
    let db: TenantDb | null = null
    try {
      db = await acquireTenantDb(tenant)
      await purgeSessionsInTenant(db, id, report, log)
      await eraseDueInTenant(db, tenant, deps, report, log)
    } catch (err) {
      // One workspace's failure (a store outage) must not stop the others. Its people stay due.
      captureError(err, { worker: 'account-erasure', tenantId: id })
      captureError(err, { worker: 'account-erasure', tenantId: id })
      log('workspace pass failed; its requests stay scheduled', { tenantId: id, err: String(err) })
    } finally {
      await db?.release().catch(() => {})
    }
  }
  try {
    const pruned = await pruneJournal(deps.storage)
    if (pruned.deleted > 0) log('erasure journal pruned', pruned)
  } catch (err) {
    captureError(err, { worker: 'account-erasure', level: 'warning' })
    captureError(err, { worker: 'account-erasure', level: 'warning' })
    log('erasure journal prune failed; retried next pass', { err: String(err) })
  }
  return report
}

/** A failure is logged and retried next pass; it never blocks the erasures. */
async function purgeSessionsInTenant(db: TenantDb, tenantId: string, report: ErasurePassReport, log: Log): Promise<void> {
  try {
    report.sessionsPurged += await purgeExpiredSessions(db.sql)
  } catch (err) {
    captureError(err, { worker: 'account-erasure', tenantId, level: 'warning' })
    log('expired session purge failed; retried next pass', { tenantId, err: String(err) })
  }
}

async function eraseDueInTenant(db: TenantDb, tenant: Tenant, deps: ErasureJobDeps, report: ErasurePassReport, log: Log): Promise<void> {
  report.retried += (await retryIncompleteErasures(db, deps, tenant)).completed
  const due = await db.sql<{ sub: string }[]>`
    SELECT sub FROM members WHERE deletion_due_at IS NOT NULL AND deletion_due_at <= now() ORDER BY deletion_due_at`
  for (const { sub } of due) {
    // Session-level lock on this pass's connection, held across eraseMember's transactions.
    const [{ locked }] = await db.sql<[{ locked: boolean }]>`SELECT pg_try_advisory_lock(${erasureLockKey(db.sql, tenant.id, sub)}) AS locked`
    if (!locked) { report.skipped += 1; continue }
    try {
      await eraseOne(db, tenant, sub, deps, report, log)
    } finally {
      await db.sql`SELECT pg_advisory_unlock(${erasureLockKey(db.sql, tenant.id, sub)})`
    }
  }
}

async function eraseOne(db: TenantDb, tenant: Tenant, sub: string, deps: ErasureJobDeps, report: ErasurePassReport, log: Log): Promise<void> {
  const [row] = await db.sql<[{ id: string; email: string | null; display_name: string | null }?]>`
    SELECT id, email, display_name FROM members WHERE sub = ${sub} AND deletion_due_at IS NOT NULL AND deletion_due_at <= now()`
  if (!row) { report.skipped += 1; return }

  const guard = await deletionGuard(db.sql, sub)
  if (guard === 'managed_by_directory') {
    await db.tx(async (tx) => {
      await tx`UPDATE members SET deletion_requested_at = NULL, deletion_due_at = NULL, updated_at = now() WHERE sub = ${sub}`
      await auditIfEntitled(tx, tenant, { actor: 'system', action: 'member.erasure_cancelled', target: `member:${sub}` })
    })
    report.blocked += 1
    log('hard delete withdrawn: the membership is managed by a directory', { tenantId: tenant.id })
    return
  }
  if (guard) {
    await db.tx(async (tx) => {
      await tx`UPDATE members SET deletion_due_at = now() + interval '1 day' WHERE sub = ${sub} AND deletion_due_at IS NOT NULL`
      await enqueueEmailOutbox([{
        tenantId: tenant.id,
        memberSub: sub,
        class: guard === 'sole_admin' ? ACCOUNT_DELETION_BLOCKED_SOLE_ADMIN_CLASS : ACCOUNT_DELETION_BLOCKED_SOLE_MEMBER_CLASS,
      }], tx)
      // The person is mailed above. For a sole-admin block, tell the other administrators too,
      // including suspended ones.
      if (guard === 'sole_admin') {
        const others = await tx<{ sub: string }[]>`SELECT sub FROM members WHERE role = 'admin' AND sub <> ${sub}`
        await enqueueEmailOutbox(others.map((o) => ({ tenantId: tenant.id, memberSub: o.sub, class: ACCOUNT_DELETION_BLOCKED_ADMIN_NOTICE_CLASS })), tx)
      }
    })
    report.blocked += 1
    log('hard delete blocked by a guard; retried tomorrow', { tenantId: tenant.id, guard })
    return
  }

  const hook = beforeErasure()
  if (hook) {
    try {
      await hook(tenant, { sub, email: row.email, displayName: row.display_name }, db.sql)
    } catch (err) {
      report.failed += 1
      captureError(err, { worker: 'account-erasure', tenantId: tenant.id })
      log('the before-erase hook failed; the person stays scheduled', { tenantId: tenant.id, err: String(err) })
      return
    }
  }

  const tombstone = newTombstone()
  try {
    await writeJournalEntry(deps.storage, newJournalEntry({ tenantId: tenant.id, tombstone, memberId: row.id }))
  } catch (err) {
    // Without a journal entry a restore could silently undo the erasure, so do not erase.
    report.failed += 1
    captureError(err, { worker: 'account-erasure', tenantId: tenant.id })
    log('erasure journal write failed; the person stays scheduled', { tenantId: tenant.id, err: String(err) })
    return
  }
  try {
    const result = await eraseMember(db, deps, tenant, sub, { tombstone })
    report.erased += 1
    log('erased', { tenantId: tenant.id, erasureId: result.erasureId, status: result.status, tombstonedRows: result.tombstonedRows })
  } catch (err) {
    // Not committed: withdraw the entry so a replay cannot erase someone this pass did not.
    await forgetJournalEntriesFor(deps.storage, tenant.id, row.id).catch((e: unknown) => {
      captureError(e, { worker: 'account-erasure', tenantId: tenant.id, level: 'warning' })
      log('could not withdraw a journal entry; the person is still due, so a replay erasing them is what the job will do anyway', { err: String(e) })
    })
    if (err instanceof ErasureRefusedError) report.blocked += 1
    else {
      report.failed += 1
      captureError(err, { worker: 'account-erasure', tenantId: tenant.id })
    }
    log('erasure failed; the person stays scheduled', { tenantId: tenant.id, err: String(err) })
  }
}

/** Start the hourly pass (from the server entry only). Tests call runAccountErasurePass directly. */
export function startAccountErasureWorker(deps: ErasureJobDeps, intervalMs = 60 * 60 * 1000, log: Log = defaultLog): () => void {
  let running = false
  const timer = setInterval(async () => {
    if (running) return
    running = true
    try {
      // A site the gate holds back must not erase from stale rows or write the shared journal, or a
      // replay could erase someone who kept their account.
      if (!(await mayDoExternalWork('account-erasure'))) return
      const r = await runInAuthzScope(SYSTEM_SCOPE, () => runAccountErasurePass(deps, { log }))
      if (r.erased + r.blocked + r.failed + r.retried > 0) log('pass done', { ...r })
    } catch (err) {
      captureError(err, { worker: 'account-erasure' })
      /* next tick retries */
    } finally {
      running = false
    }
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

export interface ReplayReport {
  /** Journal entries read. */
  entries: number
  /** Keys under the journal prefix that could not be read as an entry. */
  unreadable: string[]
  /** Restored members found and erased again. */
  reErased: number
  /** Entries whose member is not in the database (already erased, or never restored): nothing to do. */
  absent: number
  /** Entries for a workspace that does not exist in this database. */
  noWorkspace: number
  /** Restored members whose erasure was refused or failed. The restore is not safe to open. */
  failures: { tenantId: string; reason: string }[]
}

/**
 * Re-apply the journal to a restored database: erase again each entry's member (newer than `since`)
 * with the same tombstone. Missing members are a no-op, so replay is repeatable.
 */
export async function replayErasureJournal(
  deps: Omit<ErasureJobDeps, 'storage'> & { storage: StorageDriver },
  opts: { since?: Date; log?: Log } = {},
): Promise<ReplayReport> {
  const log = opts.log ?? defaultLog
  const listing = await listJournal(deps.storage)
  const entries = listing.entries.filter(({ entry }) => !opts.since || new Date(entry.at) >= opts.since)
  const report: ReplayReport = { entries: entries.length, unreadable: listing.unreadable, reErased: 0, absent: 0, noWorkspace: 0, failures: [] }
  const byTenant = new Map<string, typeof entries>()
  for (const e of entries) byTenant.set(e.entry.tenantId, [...(byTenant.get(e.entry.tenantId) ?? []), e])

  for (const [tenantId, list] of byTenant) {
    const tenant = await registry.findById(tenantId)
    if (!tenant) { report.noWorkspace += list.length; continue }
    const db = await acquireTenantDb(tenant)
    try {
      const members = await db.sql<{ id: string; sub: string }[]>`SELECT id, sub FROM members`
      const byHash = new Map(members.map((m) => [memberIdHash(tenantId, m.id), m.sub]))
      for (const { entry } of list) {
        const sub = byHash.get(entry.memberIdHash)
        if (!sub) { report.absent += 1; continue }
        try {
          await eraseMember(db, deps, tenant, sub, { tombstone: entry.tombstone })
          byHash.delete(entry.memberIdHash)
          report.reErased += 1
          log('re-erased a member the restore brought back', { tenantId, at: entry.at })
        } catch (err) {
          report.failures.push({ tenantId, reason: err instanceof ErasureRefusedError ? err.code : String(err) })
        }
      }
      await retryIncompleteErasures(db, deps, tenant)
    } finally {
      await db.release().catch(() => {})
    }
  }
  return report
}
