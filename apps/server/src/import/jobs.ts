// Background imports for archives above a size threshold, so a large import does not hold a request
// open for minutes. Built on the outbox lease (db/outbox-lease.ts). The `imports` row is both the queue
// entry and the progress/report record, so the report outlives the connection.
//
// Authz: pages are created through `createPage` as the enqueuing member, like the synchronous path.
// The route also checks `edit` before queueing so a non-editor cannot stage an archive.
import type { OpenFgaClient } from '@openfga/sdk'
import postgres from 'postgres'
import { runInAuthzScope, SYSTEM_SCOPE, check } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { claimOutboxBatch, startOutboxDrainWorker } from '../db/outbox-lease.js'
import { registry, acquireTenantDb, type TenantDb } from '../db/index.js'
import type { StorageDriver } from '../storage/index.js'
import { enqueueStoragePurge } from '../storage/purge-outbox.js'
import type { SearchDriver } from '../search/index.js'
import { runPreparedImport, type ImportReport, type PreparedImport, resolveImportPublish, ImportTooLargeError, ImportInvalidError } from './index.js'
import { prepareAnyImport, declaredFileLimit, importErrorCode, ImportFileError } from './file-import.js'
import { captureError } from '@wikistead/hooks'
import { readIntEnv } from '../env-number.js'

// A starting value to be tuned. Env-overridable without a release.
export const IMPORT_SYNC_MAX_NODES = readIntEnv('IMPORT_SYNC_MAX_NODES', process.env.IMPORT_SYNC_MAX_NODES, 200, { min: 0 })

// Longer than the shared outbox window. The claim is refreshed as pages are created, so this bounds
// "worker died" and leaves a slow worker alone.
const IMPORT_STALE_CLAIM = '5 minutes'
// Throttled so a large import does not issue one progress UPDATE per page.
const PROGRESS_WRITE_MS = 3000

export type ImportStatus = 'awaiting_upload' | 'queued' | 'running' | 'done' | 'failed'

export interface ImportRow {
  id: string
  status: ImportStatus
  nodesTotal: number
  nodesDone: number
  report: ImportReport | null
  error: string | null
  /** The stable code for a failed run, which the screen words. Null when unknown. */
  errorCode: string | null
  createdAt: Date
  updatedAt: Date
}

/**
 * The space already has an import in flight. Carries the running import so the UI can link to it.
 * Only callers with `edit` on the space reach this, the same gate the status route applies.
 */
export class ImportBusyError extends Error {
  constructor(public readonly running: { id: string; status: ImportStatus; nodesDone: number; nodesTotal: number } | null = null) {
    super('an import is already running for this space')
    this.name = 'ImportBusyError'
  }
}

function archiveKeyFor(tenantId: string, importId: string): string {
  // Server-generated: nothing from the archive reaches a path. `.bin` because the upload may be a ZIP,
  // Markdown, HTML or DOCX, sniffed by content later. Older rows may still carry a `.zip` key.
  return `imports/${tenantId}/${importId}.bin`
}

/** The content type staged uploads are written and signed with: opaque bytes, read by content later. */
const STAGED_CONTENT_TYPE = 'application/octet-stream'

/** A single file's name, used only as a label and sniffing tie-breaker, never as a path. Length-bounded. */
function cleanSourceName(name: string | null | undefined): string | null {
  if (typeof name !== 'string') return null
  const base = name.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255)
  return base || null
}

interface JobDeps { fga: OpenFgaClient; storage: StorageDriver; driver: SearchDriver }

// Direct upload of the archive to object storage.
//
// The compressed archive needs its own cap: it is stored before anything reads it, and staged archives
// are not counted against any quota. 200 MiB matches IMPORT_MAX_TOTAL_BYTES, since an export compresses.
//
// Memory: a worker holds the archive (up to this cap) while the unzip inflates up to
// IMPORT_MAX_TOTAL_BYTES more. Budget about 600 MiB per running import, and two spaces can import at once.
// Read on each call so deployments and tests can override it.
export const importMaxArchiveBytes = (): number => readIntEnv('IMPORT_MAX_ARCHIVE_BYTES', process.env.IMPORT_MAX_ARCHIVE_BYTES, 200 * 1024 * 1024, { min: 0 })
// The issued destination stays usable this long. A row still waiting a grace period after that is swept.
const IMPORT_UPLOAD_TTL_S = 15 * 60
const IMPORT_UPLOAD_SWEEP_GRACE = '10 minutes'
// Staged archives under `imports/<tenant>/` are not counted against storage quota. The per-member issue
// limit (routes/spaces.ts) and the size cap bound them, and the sweep below removes abandoned ones.
export const importUploadIssueMax = (): number => readIntEnv('IMPORT_UPLOAD_ISSUE_MAX', process.env.IMPORT_UPLOAD_ISSUE_MAX, 20, { min: 0 }) // per member per hour

/** The upload does not exist, is not the caller's, or has expired. All three get the same answer. */
export class ImportUploadNotFoundError extends Error {
  constructor() { super('upload not found'); this.name = 'ImportUploadNotFoundError' }
}
/** The confirm arrived before the archive did (the PUT has not completed, or storage does not have it). */
export class ImportUploadMissingError extends Error {
  constructor() { super('the archive has not been uploaded'); this.name = 'ImportUploadMissingError' }
}

/**
 * Issue a presigned upload URL for the archive. The caller has already passed assertCanQueueImport and the
 * per-member rate limit. The declared length is signed into the URL; confirm still checks the real size.
 */
export async function issueImportUpload(
  deps: { storage: StorageDriver },
  args: { tenantId: string; spaceId: string; userId: string; sizeBytes: number; fileName?: string | null; parentPageId?: string | null; publish?: boolean },
): Promise<{ importId: string; uploadUrl: string; expiresAt: string }> {
  if (!Number.isInteger(args.sizeBytes) || args.sizeBytes <= 0) throw new ImportInvalidError('sizeBytes must be a positive integer')
  if (args.sizeBytes > importMaxArchiveBytes()) throw new ImportTooLargeError(`the archive may not exceed ${importMaxArchiveBytes()} bytes`)
  // Early check of a named single file against its type's limit, so the user learns before uploading.
  // The job checks again by content.
  const sourceName = cleanSourceName(args.fileName)
  if (sourceName) {
    const { limit } = declaredFileLimit(sourceName)
    if (limit != null && args.sizeBytes > limit) throw new ImportFileError('file_too_large', `the file may not exceed ${limit} bytes`, limit)
  }
  const [{ id }] = await pool<[{ id: string }]>`SELECT gen_random_uuid()::text AS id`
  const key = archiveKeyFor(args.tenantId, id)
  const expiresAt = new Date(Date.now() + IMPORT_UPLOAD_TTL_S * 1000)
  await pool`
    INSERT INTO imports (id, tenant_id, space_id, executor_sub, parent_page_id, publish, archive_key, status,
                         declared_bytes, upload_expires_at, source_name)
    VALUES (${id}, ${args.tenantId}, ${args.spaceId}, ${args.userId}, ${args.parentPageId ?? null},
            ${resolveImportPublish(args.publish)}, ${key}, 'awaiting_upload', ${args.sizeBytes}, ${expiresAt}, ${sourceName})`
  const uploadUrl = await deps.storage.presignPut(key, { contentType: STAGED_CONTENT_TYPE, ttlSeconds: IMPORT_UPLOAD_TTL_S, contentLength: args.sizeBytes })
  return { importId: id, uploadUrl, expiresAt: expiresAt.toISOString() }
}

/**
 * Confirm the upload and queue the job. The route re-checks the space gate first, since permissions can
 * change between issue and confirm.
 *
 * A member can confirm only their own pending upload. The object's real size is checked and a mismatched
 * or oversized object is deleted. The unique index on queued/running rows allows one import per space.
 * A second confirm gets ImportBusyError (409) and its row stays pending until retried or swept.
 */
export async function confirmImportUpload(
  deps: { storage: StorageDriver },
  args: { tenantId: string; spaceId: string; userId: string; importId: string },
): Promise<{ importId: string }> {
  const [row] = await pool<{ archive_key: string; declared_bytes: string | null; upload_expires_at: Date | null }[]>`
    SELECT archive_key, declared_bytes, upload_expires_at FROM imports
    WHERE id = ${args.importId} AND tenant_id = ${args.tenantId} AND space_id = ${args.spaceId}
      AND executor_sub = ${args.userId} AND status = 'awaiting_upload'`
  if (!row || !row.archive_key || !row.upload_expires_at || row.upload_expires_at.getTime() < Date.now()) throw new ImportUploadNotFoundError()
  let actual: number
  try {
    actual = (await deps.storage.headObject(row.archive_key)).sizeBytes
  } catch {
    throw new ImportUploadMissingError()
  }
  if (actual <= 0 || actual > importMaxArchiveBytes() || (row.declared_bytes !== null && Number(row.declared_bytes) !== actual)) {
    // The row is the only record of the object, so delete it only after the object. The sweep retries.
    if (await deleteArchiveObject(deps, row.archive_key, args.importId)) await pool`DELETE FROM imports WHERE id = ${args.importId} AND status = 'awaiting_upload'`
    throw actual > importMaxArchiveBytes() ? new ImportTooLargeError('the uploaded archive exceeds the size limit') : new ImportInvalidError('the uploaded archive is not the size that was declared')
  }
  try {
    const moved = await pool`
      UPDATE imports SET status = 'queued', updated_at = now()
      WHERE id = ${args.importId} AND tenant_id = ${args.tenantId} AND status = 'awaiting_upload'`
    if (moved.count === 0) throw new ImportUploadNotFoundError()
  } catch (e) {
    if ((e as postgres.PostgresError)?.code === '23505') throw new ImportBusyError(await runningImportFor(args.tenantId, args.spaceId))
    throw e
  }
  return { importId: args.importId }
}

/**
 * Remove unconfirmed uploads past their expiry plus a grace period, along with their objects.
 * `storage-gc` only looks at attachments, so this is the only cleanup for the archive prefix.
 */
export async function sweepAbandonedImportUploads(deps: { storage: StorageDriver }): Promise<number> {
  const rows = await pool<{ id: string; archive_key: string | null }[]>`
    SELECT id, archive_key FROM imports
    WHERE status = 'awaiting_upload' AND upload_expires_at < now() - ${IMPORT_UPLOAD_SWEEP_GRACE}::interval
    ORDER BY upload_expires_at LIMIT 100`
  let swept = 0
  for (const r of rows) {
    // The row is the only record of the object, so keep it for the next sweep if storage refuses.
    if (r.archive_key && !(await deleteArchiveObject(deps, r.archive_key, r.id))) continue
    await pool`DELETE FROM imports WHERE id = ${r.id} AND status = 'awaiting_upload'`
    swept++
  }
  return swept
}

/**
 * Delete an archive object whose row no longer references it. If storage refuses, the key is queued in
 * the purge outbox. If that also fails, log the key so an operator can remove it by hand.
 */
async function deleteOrRecordArchive(deps: { storage: StorageDriver }, tenantId: string, key: string, importId: string): Promise<void> {
  try {
    await deps.storage.deleteObject(key)
    return
  } catch (e) {
    captureError(e, { worker: 'import', tenantId, level: 'warning' }) // queued for a later purge below
    try {
      await enqueueStoragePurge(pool, { tenantId, kind: 'import_archive', s3Key: key })
      console.warn(`import ${importId}: could not delete its archive object (${e instanceof Error ? e.message : String(e)}); the key is queued for a later purge`)
    } catch (e2) {
      captureError(e2, { worker: 'import', tenantId }) // the object now needs a person
      console.error(`import ${importId}: could not delete its archive object nor queue it for purge — remove ${key} by hand (${e2 instanceof Error ? e2.message : String(e2)})`)
    }
  }
}

/** Delete an archive object. Returns false when storage refused, so the caller can keep its row. */
async function deleteArchiveObject(deps: { storage: StorageDriver }, key: string, importId: string): Promise<boolean> {
  try {
    await deps.storage.deleteObject(key)
    return true
  } catch (e) {
    captureError(e, { worker: 'import', level: 'warning' }) // retried with the row
    console.warn(`import ${importId}: could not delete its archive object, keeping the row so it is retried: ${e instanceof Error ? e.message : String(e)}`)
    return false
  }
}

/**
 * Stage the archive and queue the job. Returns the import id for the 202.
 *
 * The archive is written before the row, so a queued row always has its bytes. If the process dies in
 * between, the result is one unreferenced object that nothing serves or counts.
 */
export async function enqueueImportJob(
  deps: { storage: StorageDriver },
  archive: Uint8Array,
  args: { tenantId: string; spaceId: string; userId: string; parentPageId?: string | null; publish?: boolean; nodesTotal: number; fileName?: string | null },
): Promise<string> {
  const [{ id }] = await pool<[{ id: string }]>`SELECT gen_random_uuid()::text AS id`
  const key = archiveKeyFor(args.tenantId, id)
  await deps.storage.putObject(key, archive, STAGED_CONTENT_TYPE)
  try {
    await pool`
      INSERT INTO imports (id, tenant_id, space_id, executor_sub, parent_page_id, publish, archive_key, status, nodes_total, source_name)
      VALUES (${id}, ${args.tenantId}, ${args.spaceId}, ${args.userId}, ${args.parentPageId ?? null},
              ${resolveImportPublish(args.publish)}, ${key}, 'queued', ${args.nodesTotal}, ${cleanSourceName(args.fileName)})`
  } catch (e) {
    await deleteOrRecordArchive(deps, args.tenantId, key, id)
    // The partial unique index enforces one import per space, so losing that race is a 409.
    if ((e as postgres.PostgresError)?.code === '23505') throw new ImportBusyError(await runningImportFor(args.tenantId, args.spaceId))
    throw e
  }
  return id
}

/**
 * The import occupying this space's slot, if any. Read after the unique-index violation. Reading before
 * the insert would be a read-then-write race. `imports` has no RLS, so the tenant is matched explicitly.
 */
async function runningImportFor(tenantId: string, spaceId: string) {
  const [row] = await pool<[{ id: string; status: ImportStatus; nodes_done: number; nodes_total: number }?]>`
    SELECT id, status, nodes_done, nodes_total FROM imports
    WHERE tenant_id = ${tenantId} AND space_id = ${spaceId} AND status IN ('queued', 'running')
    ORDER BY created_at DESC LIMIT 1`
  return row ? { id: row.id, status: row.status, nodesDone: row.nodes_done, nodesTotal: row.nodes_total } : null
}

/**
 * Read one import's status. `imports` has no RLS, so this predicate is the tenant isolation: tenant and
 * space are matched explicitly, and the caller checks `edit` on the space first. Returns null for any
 * mismatch, which the route answers with a 404.
 */
export async function readImportStatus(args: {
  id: string; tenantId: string; spaceId: string
  /**
   * Who is reading. The report and error text describe the importer's archive, so only the importer sees
   * them. Other editors see status and progress. Null is an internal read.
   */
  readerSub: string | null
}): Promise<ImportRow | null> {
  const rows = await pool<{
    id: string; status: ImportStatus; nodes_total: number; nodes_done: number; executor_sub: string
    report: ImportReport | null; error: string | null; error_code: string | null; created_at: Date; updated_at: Date
  }[]>`
    SELECT id, status, nodes_total, nodes_done, executor_sub, report, error, error_code, created_at, updated_at
    FROM imports WHERE id = ${args.id} AND tenant_id = ${args.tenantId} AND space_id = ${args.spaceId}`
  const r = rows[0]
  if (!r) return null
  if (args.readerSub !== null && args.readerSub !== r.executor_sub) {
    return {
      id: r.id, status: r.status, nodesTotal: r.nodes_total, nodesDone: r.nodes_done,
      report: null, error: null, errorCode: r.error_code, createdAt: r.created_at, updatedAt: r.updated_at,
    }
  }
  return {
    id: r.id, status: r.status, nodesTotal: r.nodes_total, nodesDone: r.nodes_done,
    // This pool returns JSONB as a string. Parse it so `report.degraded` and friends are defined.
    report: typeof r.report === 'string' ? (JSON.parse(r.report) as ImportReport) : r.report,
    error: r.error, errorCode: r.error_code, createdAt: r.created_at, updatedAt: r.updated_at,
  }
}

interface ClaimedRow {
  id: string; tenant_id: string; space_id: string; executor_sub: string
  parent_page_id: string | null; publish: boolean; archive_key: string | null; source_name: string | null
}

/**
 * One drain pass: claim a queued import and run it to completion or a recorded failure. Batch size is 1
 * because an import is long-running, and the drain worker comes straight back for the next one.
 */
export async function drainImportJobs(deps: JobDeps): Promise<number> {
  // A worker that died mid-import leaves a "running" row that blocks the space. It cannot be retried
  // (re-running would duplicate pages already created), so mark it failed. Workspaces being removed are
  // skipped: this is still a write.
  await pool`
    UPDATE imports SET status = 'failed', updated_at = now(),
      error = 'the worker stopped before this import finished; pages it had already created were kept'
    WHERE status = 'running' AND claimed_at < now() - ${IMPORT_STALE_CLAIM}::interval
      AND tenant_id NOT IN (SELECT id FROM tenants WHERE deleted_at IS NOT NULL)`

  // Uploads that were issued and never confirmed.
  await sweepAbandonedImportUploads(deps).catch(() => {})

  const rows = await claimOutboxBatch<ClaimedRow>({
    table: 'imports',
    returning: ['id', 'tenant_id', 'space_id', 'executor_sub', 'parent_page_id', 'publish', 'archive_key', 'source_name'],
    batch: 1,
    orderBy: 'created_at',
    extraDue: pool`AND status = 'queued'`,
  })
  let handled = 0
  for (const row of rows) {
    await pool`UPDATE imports SET status = 'running', updated_at = now() WHERE id = ${row.id}`
    try {
      await runOneImport(deps, row)
    } catch (e) {
      // Guarded on `status = 'running'` so this and the `done` write in runOneImport cannot overwrite
      // each other or the stale-claim reaper's mark.
      await pool`
        UPDATE imports SET status = 'failed', error = ${e instanceof Error ? e.message : String(e)},
          error_code = ${importErrorCode(e)}, archive_key = NULL, updated_at = now() WHERE id = ${row.id} AND status = 'running'`
    }
    if (row.archive_key) await deleteOrRecordArchive(deps, row.tenant_id, row.archive_key, row.id)
    handled++
  }
  return handled
}

async function runOneImport(deps: JobDeps, row: ClaimedRow): Promise<void> {
  if (!row.archive_key) throw new Error('the staged archive is missing')
  const tenant = await registry.findById(row.tenant_id)
  if (!tenant) throw new Error('tenant gone')
  const archive = await deps.storage.getObject(row.archive_key)
  // Re-prepared from the archive and never stored: the IR is derived data. The upload is sniffed by
  // content, with its name (if any) as a tie-breaker. DOCX conversion happens here.
  const prepared: PreparedImport = await prepareAnyImport(archive, row.source_name)
  // Direct uploads are queued with `nodes_total = 0`, so record the real count now.
  await pool`UPDATE imports SET nodes_total = ${prepared.nodeCount}, updated_at = now() WHERE id = ${row.id}`
  // Same tenant-scoped driver as the request path, so isolation mode does not matter here.
  const db = await acquireTenantDb(tenant)
  let lastWrite = 0
  // Set when the tenant is found to be under removal, which stops the import at the next node.
  // Checked on the same throttled cadence as the `claimed_at` refresh, so detection takes up to
  // PROGRESS_WRITE_MS; the node in flight always finishes.
  let cutForRemoval = false
  try {
    const report = await runPreparedImport(
      { db, fga: deps.fga, storage: deps.storage, driver: deps.driver },
      prepared,
      {
        tenantId: row.tenant_id, spaceId: row.space_id, userId: row.executor_sub, plan: String(tenant.plan),
        parentPageId: row.parent_page_id, publish: row.publish,
        onProgress: (done) => {
          // Checked before the throttle so the cut applies at the very next node.
          if (cutForRemoval) throw new Error('this workspace is being removed; the import was cut')
          const now = Date.now()
          if (now - lastWrite < PROGRESS_WRITE_MS) return
          lastWrite = now
          // Refreshing claimed_at keeps a long import from looking stale. Fire-and-forget.
          void pool`UPDATE imports SET nodes_done = ${done}, claimed_at = now(), updated_at = now() WHERE id = ${row.id}`
            .catch(() => {})
          void pool<{ id: string }[]>`SELECT id FROM tenants WHERE id = ${row.tenant_id} AND deleted_at IS NOT NULL`
            .then((r) => { if (r.length > 0) cutForRemoval = true })
            .catch(() => {})
        },
      },
    )
    // Guarded like the `failed` write in drainImportJobs, so a row already settled stays settled.
    await pool`
      UPDATE imports SET status = 'done', report = ${JSON.stringify(report)}::jsonb,
        nodes_done = ${report.pagesCreated}, archive_key = NULL, updated_at = now()
      WHERE id = ${row.id} AND status = 'running'`
  } finally {
    await db.release()
  }
}

// Started from the server entry. Tests call drainImportJobs directly.
export function startImportJobWorker(deps: JobDeps, intervalMs: number): () => void {
  return startOutboxDrainWorker(() => drainImportJobs(deps), intervalMs, 'imports', { external: true })
}

/**
 * The enqueue-time space gate. A space the caller cannot view gets 404 so its existence is not revealed.
 * A caller who can view but not edit gets 403.
 *
 * The space is first looked up through the request's RLS-scoped handle, because permissions are not
 * tenant-scoped: an admin of two workspaces could otherwise queue an import into the other one's space.
 */
export async function assertCanQueueImport(fga: OpenFgaClient, db: TenantDb, userId: string, spaceId: string): Promise<void> {
  const notFound = () => Object.assign(new Error('not found'), { statusCode: 404 })
  const [here] = await db.sql<{ id: string }[]>`SELECT id FROM spaces WHERE id = ${spaceId}`
  if (!here) throw notFound()
  const space = { type: 'space', id: spaceId } as const
  if (await check(fga, `user:${userId}`, 'edit', space)) return
  if (!(await check(fga, `user:${userId}`, 'view', space))) throw notFound()
  throw Object.assign(new Error('forbidden'), { statusCode: 403 })
}

// Runs a drain under the same system authz scope the worker uses (for tests and inline triggers).
export async function drainImportJobsInScope(deps: JobDeps): Promise<number> {
  return runInAuthzScope(SYSTEM_SCOPE, () => drainImportJobs(deps))
}
