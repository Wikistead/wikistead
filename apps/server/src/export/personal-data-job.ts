// The background job behind "Download my data".
//
//   request   a 'pending' row in `member_data_exports`, at most one per person
//   build     claimed via db/outbox-lease.ts. The archive is stored at `<tenant>/data-exports/<id>.zip`,
//             and the row is marked 'ready' (expiring in seven days) in the same transaction that
//             queues the "your export is ready" email
//   expire    expired rows are deleted and their objects queued for purge, in one transaction
//
// At-least-once and idempotent: the object key derives from the row id. An archive over the size
// limit is marked 'failed'. Other failures stay claimed and are retried up to MAX_BUILD_ATTEMPTS.
// Every read is scoped to both tenant and member, and the subject always comes from the session.
import type { Sql } from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import type IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { registry } from '../db/index.js'
import { claimOutboxBatch, startOutboxDrainWorker } from '../db/outbox-lease.js'
import { enqueueEmailOutbox } from '../email/outbox.js'
import { DATA_EXPORT_READY_CLASS } from '../email/data-export-classes.js'
import type { StorageDriver } from '../storage/index.js'
import { enqueueStoragePurge } from '../storage/purge-outbox.js'
import { buildPersonalDataArchive } from './personal-data.js'
import { ExportTooLargeError } from './index.js'

/** How long a finished export can be downloaded. */
export const DATA_EXPORT_TTL_DAYS = 7
const TTL = `${DATA_EXPORT_TTL_DAYS} days`
export const MAX_BUILD_ATTEMPTS = 3
/** The storage prefix for exports, per workspace. */
export const dataExportObjectName = (tenantId: string, exportId: string): string => `${tenantId}/data-exports/${exportId}.zip`

export interface DataExportState {
  status: 'pending' | 'ready' | 'failed'
  requestedAt: string
  readyAt: string | null
  expiresAt: string | null
  sizeBytes: number | null
  /** 'too_large' | 'error', set only when status is 'failed'. */
  failure: string | null
}

interface ExportRow { id: string; status: 'pending' | 'ready' | 'failed'; created_at: Date; ready_at: Date | null; expires_at: Date | null; size_bytes: string | null; failure: string | null }
const describe = (r: ExportRow): DataExportState => ({
  status: r.status,
  requestedAt: r.created_at.toISOString(),
  readyAt: r.ready_at?.toISOString() ?? null,
  expiresAt: r.expires_at?.toISOString() ?? null,
  // BIGINT arrives as a string from the driver.
  sizeBytes: r.size_bytes == null ? null : Number(r.size_bytes),
  failure: r.failure,
})

/**
 * The person's current export: a pending one, else the newest unexpired ready or failed one. Expiry
 * is checked here too, so an expired file is not offered before the sweep removes it.
 */
export async function readDataExport(sql: Sql, tenantId: string, sub: string): Promise<DataExportState | null> {
  const [row] = await sql<ExportRow[]>`
    SELECT id, status, created_at, ready_at, expires_at, size_bytes, failure FROM member_data_exports
    WHERE tenant_id = ${tenantId} AND member_sub = ${sub} AND (status = 'pending' OR expires_at > now())
    ORDER BY (status = 'pending') DESC, created_at DESC LIMIT 1`
  return row ? describe(row) : null
}

/** The person's newest downloadable archive, or null. Scoped to tenant and member. */
export async function readDownloadableExport(sql: Sql, tenantId: string, sub: string): Promise<{ id: string; objectName: string; sizeBytes: number } | null> {
  const [row] = await sql<{ id: string; object_name: string; size_bytes: string | null }[]>`
    SELECT id, object_name, size_bytes FROM member_data_exports
    WHERE tenant_id = ${tenantId} AND member_sub = ${sub} AND status = 'ready' AND expires_at > now()
    ORDER BY created_at DESC LIMIT 1`
  return row ? { id: row.id, objectName: row.object_name, sizeBytes: Number(row.size_bytes ?? 0) } : null
}

/** Queue an export. Returns `null` when one is already pending (enforced by a unique index). */
export async function requestDataExport(sql: Sql, tenantId: string, sub: string): Promise<DataExportState | null> {
  try {
    const [row] = await sql<ExportRow[]>`
      INSERT INTO member_data_exports (tenant_id, member_sub) VALUES (${tenantId}, ${sub})
      RETURNING id, status, created_at, ready_at, expires_at, size_bytes, failure`
    return describe(row!)
  } catch (err) {
    if ((err as { code?: string }).code === '23505') return null
    throw err
  }
}

export interface DataExportDeps { fga: OpenFgaClient; valkey: IORedis; storage: StorageDriver }
interface ClaimedRow { id: string; tenant_id: string; member_sub: string; attempts: number }

/** Build every claimed pending export. Returns how many rows were settled (ready, failed or dropped). */
export async function drainDataExports(deps: DataExportDeps, opts: { batch?: number } = {}): Promise<number> {
  const claimed = await claimOutboxBatch<ClaimedRow>({
    table: 'member_data_exports',
    returning: ['id', 'tenant_id', 'member_sub', 'attempts'],
    batch: opts.batch ?? 5,
    extraDue: pool`AND status = 'pending'`,
  })
  let settled = 0
  for (const row of claimed) {
    try {
      const tenant = await registry.findById(row.tenant_id)
      if (!tenant) { await pool`DELETE FROM member_data_exports WHERE id = ${row.id}`; settled++; continue }
      const archive = await buildPersonalDataArchive(tenant, row.member_sub, deps)
      const name = dataExportObjectName(row.tenant_id, row.id)
      await deps.storage.putObject(name, archive.body, 'application/zip')
      await pool.begin(async (tx) => {
        // Retire any earlier ready export for this person.
        await tx`
          UPDATE member_data_exports SET expires_at = now(), claimed_at = NULL
          WHERE tenant_id = ${row.tenant_id} AND member_sub = ${row.member_sub} AND status = 'ready' AND id <> ${row.id}`
        await tx`
          UPDATE member_data_exports
          SET status = 'ready', object_name = ${name}, size_bytes = ${archive.body.length}, ready_at = now(),
              expires_at = now() + ${TTL}::interval, claimed_at = NULL
          WHERE id = ${row.id}`
        await enqueueEmailOutbox([{ tenantId: row.tenant_id, memberSub: row.member_sub, class: DATA_EXPORT_READY_CLASS }], tx as unknown as Sql)
      })
      settled++
    } catch (err) {
      const tooLarge = err instanceof ExportTooLargeError
      const memberGone = err instanceof Error && err.message === 'personal export: the member is gone'
      if (memberGone) { await pool`DELETE FROM member_data_exports WHERE id = ${row.id}`; settled++; continue }
      if (tooLarge || row.attempts + 1 >= MAX_BUILD_ATTEMPTS) {
        await pool`
          UPDATE member_data_exports SET status = 'failed', failure = ${tooLarge ? 'too_large' : 'error'},
            expires_at = now() + ${TTL}::interval, claimed_at = NULL WHERE id = ${row.id}`
        settled++
      } else {
        // Left claimed, so the lease's stale window acts as the retry backoff.
        await pool`UPDATE member_data_exports SET attempts = attempts + 1 WHERE id = ${row.id}`
      }
    }
  }
  return settled
}

/** Delete expired exports and queue their files for purge. Returns how many were removed. */
export async function sweepExpiredDataExports(opts: { batch?: number } = {}): Promise<number> {
  const claimed = await claimOutboxBatch<{ id: string; tenant_id: string; object_name: string | null }>({
    table: 'member_data_exports',
    returning: ['id', 'tenant_id', 'object_name'],
    batch: opts.batch ?? 50,
    extraDue: pool`AND status <> 'pending' AND expires_at <= now()`,
  })
  let removed = 0
  for (const row of claimed) {
    try {
      // Delete the row and queue the purge in one transaction. This kind has no grace period.
      await pool.begin(async (tx) => {
        await tx`DELETE FROM member_data_exports WHERE id = ${row.id}`
        if (row.object_name) await enqueueStoragePurge(tx as unknown as Sql, { tenantId: row.tenant_id, kind: 'data_export', s3Key: row.object_name })
      })
      removed++
    } catch {
      // Left claimed. The lease ages it out and the next pass retries.
    }
  }
  return removed
}

export function startDataExportWorker(deps: DataExportDeps, intervalMs: number): () => void {
  return startOutboxDrainWorker(async () => (await drainDataExports(deps)) + (await sweepExpiredDataExports()), intervalMs, 'data-export', { external: true })
}
