import type { OpenFgaClient } from '@openfga/sdk'
import { captureError } from '@wikistead/hooks'
import { isAlreadyConverged, readUserTuplesByType, runInAuthzScope, SYSTEM_SCOPE, writeTuples } from '@wikistead/authz'
import { pool, registry, acquireTenantDb, listActiveTenantIds, type TenantDb } from './db/index.js'
import { enqueueOutbox, processOutboxAsync } from './search/index.js'
import type { SearchDriver } from './search/driver.js'

// Backfills the `personal@user:*` marker that keeps workspace admins out of personal spaces (and
// personal-scope templates) created before the marker existed. For each personal space: write the
// marker, then queue a search reindex through the outbox so admins drop out of the indexed viewers.
// The two live in different stores, so each is checked on its own: the marker in OpenFGA, the reindex
// in `spaces.personal_reindexed_at` (set in the same transaction as the outbox rows).
//
// Each space and template fails independently, and the pass reruns on a timer. Safe across replicas: an
// existing marker counts as written, and the reindex is claimed under a row lock.

const MARKER = { user: 'user:*', relation: 'personal' } as const

export interface MarkerReconcileResult {
  scanned: number; marked: number; reindexed: number; templatesMarked: number
  /** Units (a workspace, a space or a template) whose step threw this run. */
  failed: number
  /** Personal spaces and personal-scope templates still without the marker after this run. */
  unmarked: number
  /** Personal spaces whose post-marker reindex is still not queued after this run. */
  unindexed: number
}

/** Write the marker. A marker already there (another replica, or the store said so) counts as written. */
async function ensureMarker(fga: OpenFgaClient, object: string): Promise<void> {
  try {
    await writeTuples(fga, [{ ...MARKER, object }])
  } catch (err) {
    if (!isAlreadyConverged(err)) throw err
  }
}

export async function reconcilePersonalSpaceMarkers(fga: OpenFgaClient, driver: SearchDriver | null): Promise<MarkerReconcileResult> {
  const already = new Set(
    (await readUserTuplesByType(fga, MARKER.user, 'space:', MARKER.relation)).map((t) => t.object.slice('space:'.length)),
  )
  const templatesAlready = new Set(
    (await readUserTuplesByType(fga, MARKER.user, 'template:', MARKER.relation)).map((t) => t.object.slice('template:'.length)),
  )
  const result: MarkerReconcileResult = { scanned: 0, marked: 0, reindexed: 0, templatesMarked: 0, failed: 0, unmarked: 0, unindexed: 0 }
  for (const { id: tenantId } of await listActiveTenantIds(pool)) {
    let db: TenantDb | null = null
    try {
      const tenant = await registry.findById(tenantId)
      if (!tenant) continue
      db = await acquireTenantDb(tenant)
      const spaces = await db.sql<{ id: string; personal_reindexed_at: Date | null }[]>`
        SELECT id, personal_reindexed_at FROM spaces WHERE personal_owner_sub IS NOT NULL`
      result.scanned += spaces.length
      for (const s of spaces) {
        const hasMarker = already.has(s.id)
        if (hasMarker && s.personal_reindexed_at) continue
        try {
          if (!hasMarker) {
            await ensureMarker(fga, `space:${s.id}`)
            result.marked++
          }
          // The marker is written first, so the reindex below already leaves the admins out.
          const outbox: { id: string; pageId: string }[] = []
          await db.tx(async (tx) => {
            const claimed = await tx`
              UPDATE spaces SET personal_reindexed_at = now()
              WHERE id = ${s.id} AND personal_reindexed_at IS NULL RETURNING id`
            if (!claimed.length) return // another replica queued it first
            const pages = await tx<{ id: string }[]>`SELECT id FROM pages WHERE space_id = ${s.id}`
            for (const p of pages) outbox.push({ id: await enqueueOutbox(tx, { tenantId, pageId: p.id, operation: 'upsert' }), pageId: p.id })
          })
          result.reindexed += outbox.length
          if (driver) for (const o of outbox) processOutboxAsync(driver, o.id, { tenantId, pageId: o.pageId, operation: 'upsert' })
        } catch (err) {
          result.failed++
          if (!hasMarker && !(await markerPresent(fga, `space:${s.id}`))) result.unmarked++
          result.unindexed++
          captureError(err, { worker: 'personal-space-marker', tenantId })
        }
      }
      const templates = await db.sql<{ id: string }[]>`SELECT id FROM templates WHERE scope = 'personal'`
      for (const t of templates) {
        if (templatesAlready.has(t.id)) continue
        try {
          // One write per template: a batch is all-or-nothing and capped by the store's per-write limit.
          await ensureMarker(fga, `template:${t.id}`)
          result.templatesMarked++
        } catch (err) {
          result.failed++
          result.unmarked++
          captureError(err, { worker: 'personal-space-marker', tenantId })
        }
      }
    } catch (err) {
      // The workspace itself could not be read. Count it once and retry on the next pass.
      result.failed++
      captureError(err, { worker: 'personal-space-marker', tenantId })
    } finally {
      await db?.release().catch(() => {})
    }
  }
  return result
}

async function markerPresent(fga: OpenFgaClient, object: string): Promise<boolean> {
  try {
    // a single (user, relation, object), so at most one tuple.
    const { tuples } = await fga.read({ ...MARKER, object })
    return (tuples ?? []).length > 0
  } catch {
    return false
  }
}

export function formatMarkerReconcile(r: MarkerReconcileResult): string {
  return `personal-space-marker: scanned=${r.scanned} marked=${r.marked} reindexed=${r.reindexed} templates=${r.templatesMarked} ` +
    `failed=${r.failed} unmarked=${r.unmarked} unindexed=${r.unindexed}`
}

/**
 * Runs in the background at boot and then every `intervalMs`, under the system scope. Not behind the
 * site gate, since it repairs this site's own permission store and search index. Never blocks startup.
 */
export function startPersonalSpaceMarkerReconcile(
  fga: OpenFgaClient, driver: SearchDriver, log: (m: string) => void, warn: (m: string) => void = log,
  intervalMs = 60 * 60 * 1000,
): () => void {
  let running = false
  let first = true
  const pass = async (): Promise<void> => {
    if (running) return
    running = true
    try {
      const r = await runInAuthzScope(SYSTEM_SCOPE, () => reconcilePersonalSpaceMarkers(fga, driver))
      // Warn while anything is left over so a stuck space shows up in the log, not only in captured errors.
      if (r.failed || r.unmarked || r.unindexed) warn(formatMarkerReconcile(r))
      else if (first || r.marked || r.reindexed || r.templatesMarked) log(formatMarkerReconcile(r))
      first = false
    } catch (err) {
      captureError(err, { worker: 'personal-space-marker' }) /* next tick retries */
    } finally {
      running = false
    }
  }
  void pass()
  const timer = setInterval(() => { void pass() }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}
