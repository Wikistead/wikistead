import { createHash } from 'node:crypto'
import type { Sql, TransactionSql } from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import type { SearchDriver } from '@wikistead/hooks'
import { deleteTuples, groupFgaId, isAlreadyConverged } from '@wikistead/authz'
import { appendOperatorEntry, OPERATOR_CHAIN_LOCK } from '../audit/operator-ledger.js'
import { enqueueStoragePurge, type StoragePurgeKind } from '../storage/purge-outbox.js'
import { WORKSPACE_REMOVAL_GRACE_DAYS } from '../workspace-removal-window.js'
import { enqueueRemovalReminders } from '../email/workspace-removal-notices.js'
import { WORKSPACE_REMOVAL_REMINDER_CLASS, WORKSPACE_REMOVAL_REMINDER_DAYS } from '../email/workspace-removal-classes.js'
import { ManifestMismatchError, UnclassifiableSchemaError } from './execute-database.js'
import { executeFgaSweep } from './execute-fga.js'
import { executeSearchSweep } from './execute-search.js'
import { deriveStorageKeyColumns } from './manifest-keys.js'
import { purgeTenantDataExports } from './purge-exports.js'
import type { Queryable } from './derive.js'
import { captureError } from '@wikistead/hooks'

// Removes a workspace whose removal grace period has passed from every store, then deletes its `tenants` row.
// Steps: claim (write a `remove` manifest under the tenant row lock, after which restores are refused), billing,
// hostnames, database (delete every `tenant_id` row and queue its storage objects in one transaction), fga, search,
// finish. Each step is recorded in `tenant_sweep_progress` and reads its targets from the manifest, so a killed run
// resumes at the first unrecorded step. A failing step throws and the next pass retries it, so nothing is skipped.
// Queued storage objects are purged by the storage purge worker after PURGE_GRACE_DAYS (the backup retention).

/** What survives the database step, and why. Every other table carrying `tenant_id` is emptied for the workspace. */
export const REMOVAL_SURVIVORS: readonly { table: string; reason: string }[] = [
  { table: 'tenant_transparency_log', reason: 'the access-transparency record, which survives removal; no foreign key to tenants by design (migration 075)' },
  { table: 'tenant_sweep_manifests', reason: 'this sweep\'s own resume state; deleted by name in the finish step' },
  { table: 'storage_purge_outbox', reason: 'the storage half of this sweep: the queued objects are purged by the resident drain after the backup-retention grace' },
  { table: 'fga_tuple_outbox', reason: 'drained by the FGA step, never wiped — a queued row is the only record of a subject still in the store' },
]

/** The key-bearing columns of a workspace's rows, and the purge kind each object is queued as. */
export const REMOVAL_STORAGE_KEY_KINDS: Readonly<Record<string, StoragePurgeKind>> = {
  'attachments.s3_key': 'attachment',
  'imports.archive_key': 'import_archive',
  'members.avatar_image_key': 'member_avatar',
  'revisions.ydoc_key': 'revision_body',
  'space_settings.icon_image_key': 'space_icon',
  'tenant_settings.logo_key': 'tenant_logo',
  // Installed extension packages, running and staged.
  'extension_installs.package_key': 'extension_package',
  'extension_installs.pending_package_key': 'extension_package',
}

/** `_key` columns that are not a workspace row's pointer, with the reason. Anything else unclassified refuses the sweep. */
export const REMOVAL_STORAGE_KEY_NOT_SWEPT: readonly { column: string; reason: string }[] = [
  { column: 'revision_gc_candidates.ydoc_key', reason: 'no tenant_id: blobs whose revision row is already gone, collected by the revisions GC on its own grace' },
  { column: 'storage_purge_outbox.s3_key', reason: 'the purge queue itself (a survivor above)' },
]

const LOCK_PREFIX = 339_000_000
/** Session lock per workspace: two runners never sweep the same workspace at once (a second one skips it). */
export function removalSweepLockKey(tenantId: string): number {
  return LOCK_PREFIX + (parseInt(createHash('sha256').update(tenantId).digest('hex').slice(0, 6), 16) % 1_000_000)
}
/** The key tenant:reset takes before writing a manifest (scripts/tenant-reset.ts), so the two never interleave. */
function tenantResetLockKey(tenantId: string): number {
  return 810_000_000 + (parseInt(createHash('sha256').update(tenantId).digest('hex').slice(0, 6), 16) % 1_000_000)
}

/** Hooks for state outside this deployment's own stores. None by default. */
export interface RemovalSweepHooks {
  /**
   * Delete the external custom hostnames of a workspace being removed, given the tenant-owned domains it holds. Idempotent. A
   * throw fails the `hostnames` step and nothing after it runs, so the database step (which deletes the `custom_domains` rows
   * that are the only record of the names) does not run until it has succeeded.
   */
  removeCustomHostnames?: (tenantId: string, domains: string[]) => Promise<void>
  /**
   * End the workspace's subscription now, with no proration, refund or final invoice. Idempotent: returns `ended` when
   * this sweep ended it (now or on an earlier pass), `already_ended` otherwise. A throw fails the `billing` step, so the
   * workspace is never removed while it can still be billed.
   */
  endSubscription?: (tenantId: string, subscriptionId: string) => Promise<'ended' | 'already_ended'>
  /**
   * Stamp for immediate removal every workspace still held for its first payment past its deadline, and queue missing
   * reminders. Runs first so the same pass removes what it stamps.
   */
  expireHeldWorkspaces?: (sql: Sql, opts: { only: string[] | null; log: (msg: string, extra?: Record<string, unknown>) => void }) => Promise<HeldExpiryReport>
  /**
   * Extra data-minimisation passes run on the same admin connection. Each returns how many records it changed. A failure
   * is reported but never stops the removals.
   */
  retention?: (sql: Sql) => Promise<{ name: string; count: number }[]>
}

export interface HeldExpiryReport {
  /** Stamped for removal on this pass (and removed by it, unless a step fails). */
  expired: string[]
  /** Past the deadline but Stripe has a live subscription for it: left held for the webhook (never removed while one exists). */
  skippedLive: string[]
  /** Could not be checked (Stripe unreachable, a write failed): left as they are and retried on the next pass. */
  failed: { tenantId: string; error: string }[]
  /** Held workspaces that had no reminders queued, whose reminders this pass queued. */
  remindersQueued: string[]
}
let sweepHooks: RemovalSweepHooks = {}
/**
 * Adds to the registered hooks. Each module registers its own, and they are independent.
 */
export function registerRemovalSweepHooks(h: RemovalSweepHooks): void { sweepHooks = { ...sweepHooks, ...h } }
export function resetRemovalSweepHooks(): void { sweepHooks = {} }

export const REMOVAL_SWEEP_ACTOR = 'system:workspace-removal-sweep'

export interface RemovalSweepDeps {
  fga: OpenFgaClient
  search: SearchDriver
}

export type RemovalStep = 'claim' | 'billing' | 'hostnames' | 'database' | 'fga' | 'search' | 'finish'

export interface RemovalSweepReport {
  /** Workspaces removed on this pass. */
  swept: string[]
  /** Of those, workspaces whose earlier attempt this pass finished. */
  resumed: string[]
  /** Namespace-promoted workspaces found expired: never touched, reported for the operator (removal requests refuse them). */
  skippedNamespace: string[]
  /** Workspaces another runner held. */
  skippedLocked: string[]
  /** Workspaces whose sweep failed at a step. Retried on the next pass from that step. */
  failed: { tenantId: string; step: RemovalStep; error: string }[]
  /** Workspaces a one-week reminder was queued for on this pass. */
  remindersQueued: string[]
  /** Workspaces inside their window whose billing cancellation failed and is not reconciled. */
  billingUnreconciled: string[]
  /** The held-workspace expiry that ran first (empty without the hook). */
  held: HeldExpiryReport
  /** The retention passes (empty without the hook). `failed` names one that threw. */
  retention: { name: string; count: number }[]
  retentionFailed: string | null
}

interface Opts {
  log?: (msg: string, extra?: Record<string, unknown>) => void
  /** Restrict the pass to these workspaces (tests). The CronJob passes nothing. */
  tenantIds?: readonly string[]
  /** Test hook called after each step is recorded. Throwing from it simulates a crash at that point. */
  afterStep?: (tenantId: string, step: RemovalStep) => void | Promise<void>
}

const defaultLog = (msg: string, extra?: Record<string, unknown>) => console.log(`[workspace-removal-sweep] ${msg}`, extra ?? '')

/** One pass. Safe to run at any time and any number of times. Two runners at once sweep each workspace once. */
export async function runWorkspaceRemovalSweep(sql: Sql, deps: RemovalSweepDeps, opts: Opts = {}): Promise<RemovalSweepReport> {
  const log = opts.log ?? defaultLog
  const report: RemovalSweepReport = {
    swept: [], resumed: [], skippedNamespace: [], skippedLocked: [], failed: [], remindersQueued: [], billingUnreconciled: [],
    held: { expired: [], skippedLive: [], failed: [], remindersQueued: [] }, retention: [], retentionFailed: null,
  }
  const only = opts.tenantIds ? [...opts.tenantIds] : null

  if (sweepHooks.expireHeldWorkspaces) report.held = await sweepHooks.expireHeldWorkspaces(sql, { only, log })
  if (sweepHooks.retention) {
    try {
      report.retention = await sweepHooks.retention(sql)
    } catch (err) {
      report.retentionFailed = err instanceof Error ? err.message : String(err)
      log('a retention pass failed; retried on the next run', { error: report.retentionFailed })
    }
  }

  report.billingUnreconciled = await recordBillingFailures(sql, only, log)
  report.remindersQueued = await queueRemovalReminders(sql, only, log)

  // Expired workspaces, plus any whose sweep already started (a resume does not depend on the clock any more).
  const candidates = await sql<{ id: string; isolation: string }[]>`
    SELECT id, isolation FROM tenants
    WHERE (removal_sweep_started_at IS NOT NULL
           OR (deleted_at IS NOT NULL AND deleted_at < now() - make_interval(days => ${WORKSPACE_REMOVAL_GRACE_DAYS})))
      AND (${only === null} OR id = ANY(${only ?? []}))
    ORDER BY deleted_at NULLS FIRST, id`

  for (const t of candidates) {
    if (t.isolation !== 'logical') {
      // Promoted after the removal request: its rows are not in the tables this sweep reads, so sweeping would delete
      // nothing and report success. Reported on every pass until an operator handles it.
      report.skippedNamespace.push(t.id)
      log('refused: an expired workspace is namespace-isolated; this sweep cannot reach it; an operator must remove it', { tenantId: t.id, isolation: t.isolation })
      continue
    }
    const lock = await sql.reserve()
    try {
      const [{ locked }] = await lock<[{ locked: boolean }]>`SELECT pg_try_advisory_lock(${removalSweepLockKey(t.id)}) AS locked`
      if (!locked) { report.skippedLocked.push(t.id); continue }
      try {
        await sweepOne(sql, deps, t.id, report, log, opts.afterStep)
      } finally {
        await lock`SELECT pg_advisory_unlock(${removalSweepLockKey(t.id)})`
      }
    } finally {
      lock.release()
    }
  }
  return report
}

async function sweepOne(sql: Sql, deps: RemovalSweepDeps, tenantId: string, report: RemovalSweepReport, log: NonNullable<Opts['log']>, afterStep: Opts['afterStep']): Promise<void> {
  let step: RemovalStep = 'claim'
  try {
    const claim = await claimRemoval(sql, tenantId)
    if (claim.kind === 'not_due') return // restored (or otherwise no longer due) between the selection and the lock
    if (claim.kind === 'blocked') throw new Error(claim.reason)
    await afterStep?.(tenantId, 'claim')
    const { manifestId } = claim

    // Runs on every pass until finish, so a resumed sweep still ends the subscription before the tenant row goes.
    step = 'billing'
    await endExternalBilling(sql, tenantId, log)
    await afterStep?.(tenantId, 'billing')

    const progress = await readProgress(sql, manifestId)
    if (!progress.database_done) {
      // Must run while the `custom_domains` rows still exist. Idempotent, so it is not recorded. A crash before the
      // database step just repeats it.
      step = 'hostnames'
      await removeExternalHostnames(sql, tenantId)
      await afterStep?.(tenantId, 'hostnames')
      step = 'database'
      await executeRemovalDatabaseSweep(sql, manifestId, tenantId)
      await afterStep?.(tenantId, 'database')
    }
    if (!progress.fga_done) {
      step = 'fga'
      await executeRemovalFgaSweep(sql, deps.fga, manifestId, tenantId)
      await afterStep?.(tenantId, 'fga')
    }
    if (!progress.search_done) {
      step = 'search'
      await executeSearchSweep(sql, deps.search, manifestId, tenantId, 'remove')
      await afterStep?.(tenantId, 'search')
    }
    step = 'finish'
    await finishRemoval(sql, manifestId, tenantId)
    report.swept.push(tenantId)
    if (claim.kind === 'resume') report.resumed.push(tenantId)
    log('workspace removed', { tenantId, manifestId, resumed: claim.kind === 'resume' })
    await afterStep?.(tenantId, 'finish')
  } catch (err) {
    report.failed.push({ tenantId, step, error: String(err) })
    captureError(err, { worker: 'workspace-removal', tenantId })
    log(`failed at the ${step} step; the next pass resumes there`, { tenantId, err: String(err) })
  }
}

type Claim = { kind: 'new' | 'resume'; manifestId: string } | { kind: 'not_due' } | { kind: 'blocked'; reason: string }

/** Starts the removal irreversibly. Exported for the restore-race test. */
export async function claimRemoval(sql: Sql, tenantId: string): Promise<Claim> {
  return sql.begin(async (tx): Promise<Claim> => {
    await tx`SELECT pg_advisory_xact_lock(${tenantResetLockKey(tenantId)})`
    // FOR UPDATE: the restore route's UPDATE takes the same row lock, so the two are serial. Whichever commits first
    // decides, and the re-check below runs after a restore that won has committed.
    const [t] = await tx<{ isolation: string; deleted_at: Date | null; started: boolean; expired: boolean }[]>`
      SELECT isolation, deleted_at, removal_sweep_started_at IS NOT NULL AS started,
             COALESCE(deleted_at < now() - make_interval(days => ${WORKSPACE_REMOVAL_GRACE_DAYS}), false) AS expired
      FROM tenants WHERE id = ${tenantId} FOR UPDATE`
    if (!t) return { kind: 'not_due' }
    if (t.isolation !== 'logical') return { kind: 'blocked', reason: `isolation='${t.isolation}'` }
    const [existing] = await tx<{ id: string }[]>`
      SELECT id FROM tenant_sweep_manifests WHERE tenant_id = ${tenantId} AND operation = 'remove' ORDER BY created_at LIMIT 1`
    if (existing) {
      // Resume against the existing manifest. A fresh one would be collected from rows that may already be gone.
      await tx`INSERT INTO tenant_sweep_progress (manifest_id) VALUES (${existing.id}) ON CONFLICT (manifest_id) DO NOTHING`
      return { kind: 'resume', manifestId: existing.id }
    }
    if (!t.deleted_at || !t.expired) return { kind: 'not_due' }
    // A workspace expired while held for payment is removed only if still held. Locks are taken in the same order as
    // payment activation (tenant row, then creation row), so a payment that commits first has already cleared the stamp.
    const [held] = await tx<{ payment_pending: boolean; held_expired_at: Date | null }[]>`
      SELECT payment_pending, held_expired_at FROM account_workspace_creations WHERE tenant_id = ${tenantId} FOR UPDATE`
    if (held?.held_expired_at && !held.payment_pending) return { kind: 'not_due' }

    const [reset] = await tx<{ id: string }[]>`
      SELECT m.id FROM tenant_sweep_manifests m LEFT JOIN tenant_sweep_progress p ON p.manifest_id = m.id
      WHERE m.tenant_id = ${tenantId} AND m.operation = 'reset'
        AND (p.manifest_id IS NULL OR NOT (p.database_done AND p.fga_done AND p.search_done AND p.storage_done))
      LIMIT 1`
    if (reset) return { kind: 'blocked', reason: `an unfinished tenant:reset (manifest ${reset.id}) must be finished first` }

    const manifestId = await writeRemovalManifest(tx, tenantId)
    await tx`UPDATE tenants SET removal_sweep_started_at = now() WHERE id = ${tenantId}`
    await appendOperatorEntry(tx, { actor: REMOVAL_SWEEP_ACTOR, action: 'tenant.removal_sweep_started', target: `tenant:${tenantId}`, at: new Date().toISOString(), reason: 'maintenance' })
    return { kind: 'new', manifestId }
  })
}

/** The FGA objects of a whole workspace. Group ids are re-derived from every place a group name is stored. */
export async function collectRemovalFgaObjects(sql: Queryable, tenantId: string): Promise<string[]> {
  const ids = async (q: Promise<{ id: string }[]>) => (await q).map((r) => r.id)
  const spaces = await ids(sql<{ id: string }[]>`SELECT id FROM spaces WHERE tenant_id = ${tenantId}`)
  const pages = await ids(sql<{ id: string }[]>`SELECT id FROM pages WHERE tenant_id = ${tenantId}`)
  const templates = await ids(sql<{ id: string }[]>`SELECT id FROM templates WHERE tenant_id = ${tenantId}`)
  const names = await sql<{ name: string }[]>`
    SELECT unnest(groups) AS name FROM members WHERE tenant_id = ${tenantId}
    UNION SELECT unnest(groups) FROM member_connection_groups WHERE tenant_id = ${tenantId}
    UNION SELECT group_name FROM group_role_mappings WHERE tenant_id = ${tenantId}
    UNION SELECT group_name FROM group_admin_mappings WHERE tenant_id = ${tenantId}
    UNION SELECT group_name FROM role_assignments WHERE tenant_id = ${tenantId} AND group_name IS NOT NULL`
  const groups = new Set(names.filter((n) => n.name).map((n) => `group:${groupFgaId(tenantId, n.name)}`))
  // A grant row names its group object already (`group:<id>#member`): keep the object, drop the relation.
  const principals = await sql<{ principal: string }[]>`
    SELECT DISTINCT principal FROM role_assignments WHERE tenant_id = ${tenantId} AND principal LIKE 'group:%'`
  for (const p of principals) groups.add(p.principal.split('#')[0]!)
  return [
    `tenant:${tenantId}`,
    ...spaces.map((id) => `space:${id}`),
    ...pages.map((id) => `page:${id}`),
    ...templates.map((id) => `template:${id}`),
    ...[...groups].sort(),
  ]
}

/** Every `_key` column must be classified before anything is read through it: an unknown one refuses the sweep. */
async function assertStorageKeyColumnsClassified(sql: Queryable): Promise<void> {
  const { covered, deferred, unknown } = await deriveStorageKeyColumns(sql)
  const known = new Set([...Object.keys(REMOVAL_STORAGE_KEY_KINDS), ...REMOVAL_STORAGE_KEY_NOT_SWEPT.map((c) => c.column)])
  const unclassified = [...unknown, ...covered, ...deferred].filter((c) => !known.has(c))
  if (unclassified.length > 0) throw new UnclassifiableSchemaError(unclassified.map((c) => `${c}: a storage-key column the removal sweep does not classify`))
  const present = new Set([...covered, ...deferred])
  const missing = Object.keys(REMOVAL_STORAGE_KEY_KINDS).filter((c) => !present.has(c))
  if (missing.length > 0) throw new UnclassifiableSchemaError(missing.map((c) => `${c}: classified but absent from the schema — the derivation is likely broken`))
}

/** Every storage object the workspace's rows point at, with the purge kind it is queued as. */
async function collectRemovalStorageObjects(sql: Queryable, tenantId: string): Promise<{ kind: StoragePurgeKind; key: string }[]> {
  await assertStorageKeyColumnsClassified(sql)
  const out: { kind: StoragePurgeKind; key: string }[] = []
  for (const [col, kind] of Object.entries(REMOVAL_STORAGE_KEY_KINDS)) {
    const [table, column] = col.split('.') as [string, string]
    const rows = await sql.unsafe<{ key: string }[]>(
      `SELECT DISTINCT ${quoteIdent(column)} AS key FROM ${quoteIdent(table)} WHERE tenant_id = $1 AND ${quoteIdent(column)} IS NOT NULL`, [tenantId])
    for (const r of rows) out.push({ kind, key: r.key })
  }
  const exports = await sql<{ key: string }[]>`SELECT object_name AS key FROM member_data_exports WHERE tenant_id = ${tenantId} AND object_name IS NOT NULL`
  for (const r of exports) out.push({ kind: 'data_export', key: r.key })
  return out
}

async function writeRemovalManifest(tx: TransactionSql, tenantId: string): Promise<string> {
  const fgaObjectIds = await collectRemovalFgaObjects(tx, tenantId)
  const storageKeys = [...new Set((await collectRemovalStorageObjects(tx, tenantId)).map((o) => o.key))].sort()
  const pageIds = fgaObjectIds.filter((o) => o.startsWith('page:')).map((o) => o.slice('page:'.length))
  const [row] = await tx<{ manifest_id: string }[]>`
    WITH manifest AS (
      INSERT INTO tenant_sweep_manifests (tenant_id, operation, keep_space_ids, fga_object_ids, storage_keys, search_document_ids)
      VALUES (${tenantId}, 'remove', ${[]}, ${fgaObjectIds}, ${storageKeys}, ${pageIds})
      RETURNING id
    )
    INSERT INTO tenant_sweep_progress (manifest_id) SELECT id FROM manifest RETURNING manifest_id`
  return row!.manifest_id
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

export interface RemovalTablePlan {
  /** Tables emptied for the workspace, children before parents. */
  ordered: string[]
}

/**
 * The tables a removal empties, in an order the foreign keys accept. Read from the schema (every
 * table carrying `tenant_id`, union every table with a foreign key to `tenants`), minus the named
 * survivors. Before anything is deleted, it refuses any shape it cannot reason about: a foreign key to
 * `tenants` not on `tenant_id`, a table outside the set whose foreign key into it would block or
 * cascade, or a cycle of blocking keys inside it.
 */
export async function planRemovalTables(sql: Queryable): Promise<RemovalTablePlan> {
  const withColumn = (await sql<{ t: string }[]>`
    SELECT c.table_name AS t FROM information_schema.columns c
    JOIN information_schema.tables tb ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name AND tb.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id'`).map((r) => r.t)
  const fks = await sql<{ child: string; parent: string; rule: string; cols: string[]; name: string }[]>`
    SELECT c.relname AS child, p.relname AS parent, con.confdeltype::text AS rule, con.conname AS name,
           array(SELECT a.attname::text FROM unnest(con.conkey) k JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k) AS cols
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace cn ON cn.oid = c.relnamespace AND cn.nspname = 'public'
    JOIN pg_class p ON p.oid = con.confrelid JOIN pg_namespace pn ON pn.oid = p.relnamespace AND pn.nspname = 'public'
    WHERE con.contype = 'f'`

  const fatal: string[] = []
  const survivors = new Set(REMOVAL_SURVIVORS.map((s) => s.table))
  const set = new Set(withColumn.filter((t) => t !== 'tenants' && !survivors.has(t)))
  for (const fk of fks.filter((f) => f.parent === 'tenants')) {
    if (fk.cols.length !== 1 || fk.cols[0] !== 'tenant_id') fatal.push(`${fk.child}[${fk.name}]: references tenants through ${fk.cols.join(',')}, not tenant_id`)
    if (survivors.has(fk.child)) fatal.push(`${fk.child}[${fk.name}]: a survivor that references tenants cannot outlive its row`)
    set.add(fk.child)
  }
  if (set.size === 0) fatal.push('no table carries tenant_id — the derivation query itself is broken')

  // Edges that constrain the order: child -> parent, both emptied, where deleting the parent first would be refused.
  const blocking = (rule: string) => rule === 'a' || rule === 'r' || rule === 'd'
  const before = new Map<string, Set<string>>([...set].map((t) => [t, new Set<string>()])) // parent -> children that must go first
  for (const fk of fks) {
    if (fk.parent === 'tenants' || !set.has(fk.parent)) continue
    if (!set.has(fk.child)) {
      // A table outside the workspace's set pointing into it: a blocking key would refuse the sweep half-way, a
      // cascading one would delete rows this sweep was never told about. Only SET NULL is harmless.
      if (fk.rule !== 'n') fatal.push(`${fk.child}[${fk.name}]: outside the removal set, references ${fk.parent} with delete rule '${fk.rule}'`)
      continue
    }
    if (fk.child !== fk.parent && blocking(fk.rule)) before.get(fk.parent)!.add(fk.child)
  }
  if (fatal.length > 0) throw new UnclassifiableSchemaError(fatal)

  // Kahn's algorithm, children first. A table is ready when every child that must precede it is placed.
  const ordered: string[] = []
  const remaining = new Set(set)
  while (remaining.size > 0) {
    const ready = [...remaining].filter((t) => [...before.get(t)!].every((c) => !remaining.has(c))).sort()
    if (ready.length === 0) throw new UnclassifiableSchemaError([`a cycle of blocking foreign keys among: ${[...remaining].sort().join(', ')}`])
    for (const t of ready) { ordered.push(t); remaining.delete(t) }
  }
  return { ordered }
}

async function loadManifest(sql: Queryable, manifestId: string, tenantId: string): Promise<void> {
  const [m] = await sql<{ tenant_id: string; operation: string }[]>`SELECT tenant_id, operation FROM tenant_sweep_manifests WHERE id = ${manifestId}`
  if (!m) throw new ManifestMismatchError(`no manifest ${manifestId}`)
  if (m.tenant_id !== tenantId) throw new ManifestMismatchError(`manifest ${manifestId} belongs to tenant ${m.tenant_id}, not ${tenantId}`)
  if (m.operation !== 'remove') throw new ManifestMismatchError(`manifest ${manifestId} is a '${m.operation}' manifest, not 'remove'`)
}

/** The database step (and, atomically with it, the storage step). */
export async function executeRemovalDatabaseSweep(sql: Sql, manifestId: string, tenantId: string): Promise<{ rows: number; objects: number }> {
  return sql.begin(async (tx) => {
    await loadManifest(tx, manifestId, tenantId)
    const { ordered } = await planRemovalTables(tx)
    const objects = await collectRemovalStorageObjects(tx, tenantId)
    // Stored data exports: rows deleted and objects queued by the same helper tenant:reset uses.
    await purgeTenantDataExports(tx as unknown as Sql, tenantId)
    let rows = 0
    for (const table of ordered) {
      rows += (await tx.unsafe(`DELETE FROM ${quoteIdent(table)} WHERE tenant_id = $1`, [tenantId])).count ?? 0
    }
    // Queued after the rows are gone, in the same transaction, so the frozen-copy check sees no row naming the key and a
    // crash rolls back both.
    const queued = new Set<string>()
    for (const o of objects) {
      if (o.kind === 'data_export' || queued.has(o.key)) continue // exports were queued by purgeTenantDataExports
      queued.add(o.key)
      await enqueueStoragePurge(tx as unknown as Sql, { tenantId, kind: o.kind, s3Key: o.key })
    }
    const updated = await tx`
      UPDATE tenant_sweep_progress SET database_done = true, storage_done = true, updated_at = now() WHERE manifest_id = ${manifestId}`
    if (updated.count !== 1) throw new ManifestMismatchError(`expected exactly one progress row for manifest ${manifestId}, updated ${updated.count}`)
    return { rows, objects: objects.length }
  })
}

/**
 * Deliver the workspace's queued tuple deletes before the objects are cleared. A delete the store reports as
 * already converged counts as delivered. Anything else throws: the row stays, the step is not recorded, and the
 * sweep stops here until a person looks.
 */
async function drainWorkspaceTupleQueue(sql: Sql, fga: OpenFgaClient, tenantId: string): Promise<number> {
  const rows = await sql<{ id: string; subject: string; relation: string; object: string }[]>`
    SELECT id, subject, relation, object FROM fga_tuple_outbox WHERE tenant_id = ${tenantId} ORDER BY created_at`
  for (const r of rows) {
    try {
      await deleteTuples(fga, [{ user: r.subject, relation: r.relation, object: r.object }])
    } catch (err) {
      if (!isAlreadyConverged(err)) throw new Error(`queued tuple delete ${r.id} (${r.relation} on ${r.object}) would not land: ${String(err)}`)
    }
    await sql`DELETE FROM fga_tuple_outbox WHERE id = ${r.id}`
  }
  return rows.length
}

export async function executeRemovalFgaSweep(sql: Sql, fga: OpenFgaClient, manifestId: string, tenantId: string): Promise<void> {
  await loadManifest(sql, manifestId, tenantId)
  await drainWorkspaceTupleQueue(sql, fga, tenantId)
  await executeFgaSweep(sql, fga, manifestId, tenantId, 'remove')
}

async function readProgress(sql: Queryable, manifestId: string) {
  const [p] = await sql<{ database_done: boolean; fga_done: boolean; search_done: boolean; storage_done: boolean }[]>`
    SELECT database_done, fga_done, search_done, storage_done FROM tenant_sweep_progress WHERE manifest_id = ${manifestId}`
  if (!p) throw new ManifestMismatchError(`no progress row for manifest ${manifestId}`)
  return p
}

/**
 * Verify, then remove the `tenants` row and the manifest in one transaction. Sessions need no step: every request
 * resolves the workspace from its row first, so they open nothing once it is gone.
 */
export async function finishRemoval(sql: Sql, manifestId: string, tenantId: string): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`SELECT 1 FROM tenants WHERE id = ${tenantId} FOR UPDATE`
    await loadManifest(tx, manifestId, tenantId)
    const p = await readProgress(tx, manifestId)
    const notDone = Object.entries(p).filter(([, v]) => !v).map(([k]) => k)
    if (notDone.length > 0) throw new Error(`refusing to remove the tenant row: ${notDone.join(', ')} not recorded`)
    const [{ n }] = await tx<[{ n: number }]>`SELECT count(*)::int AS n FROM fga_tuple_outbox WHERE tenant_id = ${tenantId}`
    if (n > 0) throw new Error(`refusing to remove the tenant row: ${n} queued tuple delete(s) still pending`)
    const { ordered } = await planRemovalTables(tx)
    const left: string[] = []
    for (const table of ordered) {
      const [{ c }] = await tx.unsafe<[{ c: number }]>(`SELECT count(*)::int AS c FROM ${quoteIdent(table)} WHERE tenant_id = $1`, [tenantId])
      if (c > 0) left.push(`${table} (${c})`)
    }
    if (left.length > 0) throw new Error(`refusing to remove the tenant row: rows remain in ${left.join(', ')}`)
    await tx`UPDATE tenant_sweep_progress SET sessions_done = true, updated_at = now() WHERE manifest_id = ${manifestId}`
    await tx`DELETE FROM tenants WHERE id = ${tenantId}`
    await tx`DELETE FROM tenant_sweep_manifests WHERE id = ${manifestId}` // the progress row cascades
    await appendOperatorEntry(tx, { actor: REMOVAL_SWEEP_ACTOR, action: 'tenant.removal_swept', target: `tenant:${tenantId}`, at: new Date().toISOString(), reason: 'maintenance' })
  })
}

/**
 * The API server records failed billing cancellations on the tenant row but has no admin connection. This pass writes
 * each into the operator ledger once and returns every workspace still in that state.
 */
async function recordBillingFailures(sql: Sql, only: string[] | null, log: NonNullable<Opts['log']>): Promise<string[]> {
  const rows = await sql<{ id: string; recorded: boolean }[]>`
    SELECT id, removal_billing_failure_recorded_at IS NOT NULL AS recorded FROM tenants
    WHERE deleted_at IS NOT NULL AND removal_billing_failed_at IS NOT NULL
      AND (${only === null} OR id = ANY(${only ?? []}))
    ORDER BY id`
  for (const r of rows.filter((x) => !x.recorded)) {
    await sql.begin(async (tx) => {
      const marked = await tx`
        UPDATE tenants SET removal_billing_failure_recorded_at = now()
        WHERE id = ${r.id} AND removal_billing_failed_at IS NOT NULL AND removal_billing_failure_recorded_at IS NULL`
      if (marked.count === 1) {
        await appendOperatorEntry(tx, { actor: REMOVAL_SWEEP_ACTOR, action: 'tenant.removal_billing_unreconciled', target: `tenant:${r.id}`, at: new Date().toISOString(), reason: 'maintenance' })
      }
    })
  }
  for (const r of rows) log('billing was not cancelled for a workspace awaiting removal; reconcile it in Stripe', { tenantId: r.id })
  return rows.map((r) => r.id)
}

export const REMOVAL_BILLING_ENDED_ACTION = 'tenant.removal_billing_ended'

/**
 * Ends the subscription of a workspace being removed. The Stripe call runs outside any transaction. The ledger entry is
 * written afterwards under the chain lock, at most once per workspace, so a retry after a crash still writes it.
 */
async function endExternalBilling(sql: Sql, tenantId: string, log: NonNullable<Opts['log']>): Promise<void> {
  if (!sweepHooks.endSubscription) return
  const [t] = await sql<{ sub: string | null }[]>`SELECT stripe_subscription_id AS sub FROM tenants WHERE id = ${tenantId}`
  if (!t?.sub) return
  const outcome = await sweepHooks.endSubscription(tenantId, t.sub)
  if (outcome !== 'ended') return
  const target = `tenant:${tenantId}`
  const wrote = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${OPERATOR_CHAIN_LOCK})`
    const [seen] = await tx`SELECT 1 FROM operator_audit_log WHERE action = ${REMOVAL_BILLING_ENDED_ACTION} AND target = ${target} LIMIT 1`
    if (seen) return false
    await appendOperatorEntry(tx, { actor: REMOVAL_SWEEP_ACTOR, action: REMOVAL_BILLING_ENDED_ACTION, target, at: new Date().toISOString(), reason: 'maintenance' })
    return true
  })
  if (wrote) log('the subscription of the workspace being removed was ended in Stripe', { tenantId })
}

/** The tenant-owned custom domains of a workspace. An operator-registered `shell` row is the deployment's own entrance
 *  and does not belong to the tenant. */
async function removeExternalHostnames(sql: Sql, tenantId: string): Promise<void> {
  if (!sweepHooks.removeCustomHostnames) return
  const rows = await sql<{ domain: string }[]>`SELECT domain FROM custom_domains WHERE tenant_id = ${tenantId} AND source <> 'shell' ORDER BY domain`
  if (rows.length > 0) await sweepHooks.removeCustomHostnames(tenantId, rows.map((r) => r.domain))
}

/**
 * Queues the one-week reminder to every administrator. The stamp and the queued rows share a transaction, so each
 * workspace is reminded exactly once. Only logical workspaces whose removal has not started qualify.
 */
async function queueRemovalReminders(sql: Sql, only: string[] | null, log: NonNullable<Opts['log']>): Promise<string[]> {
  const due = await sql<{ id: string }[]>`
    SELECT id FROM tenants
    WHERE deleted_at IS NOT NULL AND removal_sweep_started_at IS NULL AND removal_reminder_enqueued_at IS NULL AND isolation = 'logical'
      AND deleted_at <= now() - make_interval(days => ${WORKSPACE_REMOVAL_GRACE_DAYS - WORKSPACE_REMOVAL_REMINDER_DAYS})
      AND deleted_at > now() - make_interval(days => ${WORKSPACE_REMOVAL_GRACE_DAYS})
      AND (${only === null} OR id = ANY(${only ?? []}))
    ORDER BY id`
  const queued: string[] = []
  for (const t of due) {
    const ok = await sql.begin(async (tx) => {
      const marked = await tx`
        UPDATE tenants SET removal_reminder_enqueued_at = now()
        WHERE id = ${t.id} AND deleted_at IS NOT NULL AND removal_sweep_started_at IS NULL AND removal_reminder_enqueued_at IS NULL`
      if (marked.count === 0) return false // restored, or another run got there first
      await enqueueRemovalReminders(tx as unknown as Sql, t.id, WORKSPACE_REMOVAL_REMINDER_CLASS)
      return true
    })
    if (ok) { queued.push(t.id); log('removal reminder queued for the administrators', { tenantId: t.id }) }
  }
  return queued
}
