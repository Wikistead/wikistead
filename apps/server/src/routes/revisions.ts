import * as Y from 'yjs'
import type { FastifyInstance } from 'fastify'
import type { OpenFgaClient } from '@openfga/sdk'
import type IORedis from 'ioredis'
import { check } from '@wikistead/authz'
import { resolveEntitlements } from '@wikistead/entitlements'
import { emit } from '@wikistead/events'
import type { Sql } from 'postgres'
import { withTenantTx } from '../db/index.js'
import { fanOutFeedEvent } from './notifications.js'
import type { TenantDb } from '../db/index.js'
import type { StorageDriver } from '../storage/index.js'
import { resolveAuthorIdentities, authorFields } from '../author-identity.js'
import { docName } from '@wikistead/types'
import { flushDraft } from '../collab-flush.js'
import { storeRevisionYdoc, readRevisionYdoc } from './revision-ydoc.js'
import { assertStorageQuotaNotExceeded } from '../storage-quota.js'
import { reconcileTaskChecks, requireModerate, requireNotTrashed } from './pages.js'
import { problem, problemFromLegacy } from '../problem.js'
import { openCursor, sealNext } from '../pagination-cursor.js'

interface RevisionRow {
  id: string; tenant_id: string; page_id: string
  title: string; created_by: string | null; created_at: Date
}
export interface RevisionSummary {
  id: string; pageId: string; title: string; createdBy: string | null; createdAt: Date
  // Author display name/avatar resolved on this view-gated history response.
  createdByName?: string | null; createdByHasAvatar?: boolean
}

// ── computeRestoreUpdate ────────────────────────────────────────────────────
//
// Produces a Y.Doc update that makes the current doc's text match the snapshot: delete every current
// character, then insert the snapshot text. Append-only, so connected clients can apply the delta.
//
// Each restore tombstones the whole text, and Yjs keeps tombstones, so repeated restores grow
// pages.ydoc. Do not rebuild the state from the text: a tab that reconnects would then double the page.
export function computeRestoreUpdate(current: Buffer, snapshot: Buffer): Uint8Array {
  const snapDoc = new Y.Doc()
  Y.applyUpdate(snapDoc, new Uint8Array(snapshot))
  return computeRestoreUpdateToText(current, snapDoc.getText('content').toString())
}

// Same delta, targeting already-decoded text so the caller can transform it first (e.g. checkbox
// reconciliation).
export function computeRestoreUpdateToText(current: Buffer, targetText: string): Uint8Array {
  const currentDoc = new Y.Doc()
  Y.applyUpdate(currentDoc, new Uint8Array(current))
  const currentSV = Y.encodeStateVector(currentDoc)

  // Build restore operations on top of current state
  const restoreDoc = new Y.Doc()
  Y.applyUpdate(restoreDoc, new Uint8Array(current))
  const t = restoreDoc.getText('content')
  t.delete(0, t.length)
  t.insert(0, targetText)

  // Return only the delta (operations added since currentDoc state)
  return Y.encodeStateAsUpdate(restoreDoc, currentSV)
}

// ── Service functions ─────────────────────────────────────────────────────

// History retention cutoff: revisions older than this are hidden and not restorable on the plan.
function retentionCutoff(plan: string): Date {
  const days = resolveEntitlements(plan).historyRetentionDays
  return isFinite(days) ? new Date(Date.now() - days * 86_400_000) : new Date(0)
}

/** How many revisions one response may carry. */
export const REVISIONS_PAGE_LIMIT = 100

export interface RevisionsPage { revisions: RevisionSummary[]; nextCursor: string | null }

export async function listRevisions(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageId: string; userId: string; plan: string; limit?: number; cursor?: string },
): Promise<RevisionsPage> {
  const canView = await check(fga, `user:${args.userId}`, 'view', { type: 'page', id: args.pageId })
  if (!canView) throw Object.assign(new Error('not found'), { statusCode: 404 }) // 404 so the page's existence is not revealed

  // The cursor's timestamp is an epoch, because the driver rounds a timestamp parameter
  // to milliseconds, and on this DESC walk that would skip revisions. `id` breaks ties, since a bulk
  // revert can write two revisions in the same instant.
  const limit = Math.min(500, Math.max(1, args.limit ?? REVISIONS_PAGE_LIMIT))
  const bar = args.cursor?.indexOf('|') ?? -1
  const after = args.cursor && bar > 0 ? { at: args.cursor.slice(0, bar), id: args.cursor.slice(bar + 1) } : null
  // Retention depends on the plan.
  const rows = await db.sql<(RevisionRow & { cursor_at: string })[]>`
    SELECT id, tenant_id, page_id, title, created_by, created_at,
           extract(epoch from created_at)::text AS cursor_at
    FROM revisions WHERE page_id = ${args.pageId} AND created_at >= ${retentionCutoff(args.plan)}
      ${after ? db.sql`AND (created_at, id) < (to_timestamp(${after.at}::numeric), ${after.id})` : db.sql``}
    ORDER BY created_at DESC, id DESC
    LIMIT ${limit + 1}
  `
  // Author names are resolved after the view gate, on the caller's RLS handle. A revision's created_by
  // is the FGA principal form (`user:<sub>`, guest:, anon:), so strip `user:` to match members.sub.
  const bareSub = (s: string | null): string | null => (s == null ? null : s.startsWith('user:') ? s.slice(5) : s)
  // The extra row fetched to detect a next page is dropped before the name lookup.
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const last = page[page.length - 1]
  const authorIds = await resolveAuthorIdentities(db, page.map(r => bareSub(r.created_by)).filter((s): s is string => s != null))
  return {
    revisions: page.map(r => {
      const by = authorFields(authorIds, bareSub(r.created_by))
      return { id: r.id, pageId: r.page_id, title: r.title, createdBy: r.created_by, createdByName: by.name, createdByHasAvatar: by.hasAvatar, createdAt: r.created_at }
    }),
    nextCursor: hasMore && last ? `${last.cursor_at}|${last.id}` : null,
  }
}

/**
 * The whole history, walking every page until `nextCursor` is null.
 */
export async function listAllRevisions(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageId: string; userId: string; plan: string },
): Promise<RevisionSummary[]> {
  const out: RevisionSummary[] = []
  let cursor: string | undefined
  do {
    const page: RevisionsPage = await listRevisions(db, fga, { ...args, ...(cursor ? { cursor } : {}) })
    out.push(...page.revisions)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return out
}

// Whether the plan's retention window hides older revisions. The data is kept, so the UI shows an
// upgrade hint instead of implying there is no older history.
export async function hasHiddenRevisions(db: TenantDb, args: { pageId: string; plan: string }): Promise<boolean> {
  if (!isFinite(resolveEntitlements(args.plan).historyRetentionDays)) return false
  const [row] = await db.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM revisions
    WHERE page_id = ${args.pageId} AND created_at < ${retentionCutoff(args.plan)}
  `
  return (row?.n ?? 0) > 0
}

// Decoded Markdown body of one revision, for the diff view. View-gated like the list, and a revision
// outside the retention window is not found. The client diffs it against the published text.
export async function getRevisionContent(
  db: TenantDb,
  fga: OpenFgaClient,
  storage: StorageDriver,
  args: { pageId: string; revId: string; userId: string; plan: string },
): Promise<{ content: string }> {
  const canView = await check(fga, `user:${args.userId}`, 'view', { type: 'page', id: args.pageId })
  if (!canView) throw Object.assign(new Error('not found'), { statusCode: 404 }) // 404 so the page's existence is not revealed
  const [rev] = await db.sql<[{ ydoc: Buffer | null; ydoc_key: string | null }]>`
    SELECT ydoc, ydoc_key FROM revisions
    WHERE id = ${args.revId} AND page_id = ${args.pageId} AND created_at >= ${retentionCutoff(args.plan)}
  `
  if (!rev) throw Object.assign(new Error('revision not found'), { statusCode: 404 })
  const bytes = await readRevisionYdoc(storage, rev) // inline or offloaded, and throws if the object is missing
  const doc = new Y.Doc()
  Y.applyUpdate(doc, bytes)
  return { content: doc.getText('content').toString() }
}

// Restore a page to a revision by appending a delete+insert update, so live clients can apply the delta
// without losing concurrent edits.
//
// Write order:
//   1. pages.ydoc in the DB. This is what matters, since clients reload it on reconnect.
//   2. A new revision (always), so the restore can be undone.
//   3. search_outbox entry.
//   4. Valkey publish, best effort, for immediate propagation to live clients.
export async function restoreRevision(
  db: TenantDb,
  fga: OpenFgaClient,
  valkey: IORedis,
  storage: StorageDriver,
  // keepDraft: refuse with 409 `unpublished_changes` instead of replacing a draft that differs from the
  // published text. Set by callers that cannot ask the user first.
  args: { tenantId: string; pageId: string; revId: string; userId: string; plan: string; keepDraft?: boolean },
): Promise<{ documentName: string }> {
  const canEdit = await check(fga, `user:${args.userId}`, 'edit', { type: 'page', id: args.pageId })
  if (!canEdit) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  // A restore always publishes a new revision, so it is subject to the storage quota.
  await assertStorageQuotaNotExceeded(db, args.tenantId, args.plan)

  // Flush the live document first so text not yet saved is replaced too and never mixed into the result.
  await flushDraft(valkey, docName(args.tenantId, args.pageId))

  // Current ydoc, plus space_id for the feed event below.
  const [current] = await db.sql<[{ ydoc: Buffer | null; title: string; space_id: string; published_md: string | null }]>`
    SELECT ydoc, title, space_id, published_md FROM pages WHERE id = ${args.pageId}
  `
  if (!current) throw Object.assign(new Error('not found'), { statusCode: 404 })

  // A revision outside the retention window is not found, matching listRevisions.
  const [rev] = await db.sql<[{ ydoc: Buffer | null; ydoc_key: string | null; tenant_id: string }]>`
    SELECT ydoc, ydoc_key, tenant_id FROM revisions
    WHERE id = ${args.revId} AND page_id = ${args.pageId} AND created_at >= ${retentionCutoff(args.plan)}
  `
  if (!rev) throw Object.assign(new Error('revision not found'), { statusCode: 404 })

  if (!current.ydoc) throw Object.assign(new Error('no saved ydoc for this page'), { statusCode: 409 })

  if (args.keepDraft) {
    const saved = new Y.Doc()
    Y.applyUpdate(saved, new Uint8Array(current.ydoc))
    if (saved.getText('content').toString() !== (current.published_md ?? '')) {
      throw Object.assign(new Error('the page has unpublished changes'), { statusCode: 409, code: 'unpublished_changes' })
    }
  }

  const revBytes = await readRevisionYdoc(storage, rev)
  // Do not revert live task progress: if the task list is unchanged, keep the current checkbox states
  // on top of the restored text. Otherwise the revision's states stand. The result is written to both
  // the draft and published_md.
  const snapDoc = new Y.Doc(); Y.applyUpdate(snapDoc, new Uint8Array(revBytes))
  const currentDoc0 = new Y.Doc(); Y.applyUpdate(currentDoc0, new Uint8Array(current.ydoc))
  const reconciledText = reconcileTaskChecks(currentDoc0.getText('content').toString(), snapDoc.getText('content').toString())
  const restoreUpdate = computeRestoreUpdateToText(current.ydoc, reconciledText)

  // Apply restore update to get new full state
  const restoredDoc = new Y.Doc()
  Y.applyUpdate(restoredDoc, new Uint8Array(current.ydoc))
  Y.applyUpdate(restoredDoc, restoreUpdate)
  const newYdoc = Buffer.from(Y.encodeStateAsUpdate(restoredDoc))
  // A restore also republishes: the restored text becomes published_md and the new revision the
  // published pointer, otherwise viewers would still see the old version.
  const restoredMd = restoredDoc.getText('content').toString()

  // Store the revision bytes first: if the put fails no row is written, so nothing points at a
  // missing object.
  const newRevKey = await storeRevisionYdoc(storage, args.tenantId, newYdoc)

  // Write the new state and revision, and repoint published_* to it.
  await withTenantTx(args.tenantId, async (tx) => {
    const [newRev] = await tx<[{ id: string }]>`
      INSERT INTO revisions (tenant_id, page_id, ydoc_key, title, created_by, size_bytes)
      VALUES (${args.tenantId}, ${args.pageId}, ${newRevKey}, ${current.title}, ${`user:${args.userId}`}, ${newYdoc.byteLength})
      RETURNING id
    `
    await tx`
      UPDATE pages SET ydoc = ${newYdoc}, updated_at = now(),
        published_md = ${restoredMd}, published_revision_id = ${newRev.id}, published_at = now(),
        has_unpublished_changes = false
      WHERE id = ${args.pageId}
    `
    await tx`
      INSERT INTO search_outbox (tenant_id, page_id, operation)
      VALUES (${args.tenantId}, ${args.pageId}, 'upsert')
    `
    // Feed event inside the transaction, so it is delivered even if the process crashes after commit.
    // The actor is the member, and the feed groups runs by actor for one-click revert.
    await fanOutFeedEvent(tx as unknown as Sql, { tenantId: args.tenantId, eventType: 'page.restored', pageId: args.pageId, spaceId: current.space_id, actor: `user:${args.userId}`, publishedAt: new Date(), revisionId: newRev.id })
  })

  // Best effort: pages.ydoc is already updated, and clients that miss this reload it on reconnect.
  const documentName = `t:${args.tenantId}:p:${args.pageId}`
  try {
    await valkey.publish(`wks:restore:${documentName}`, Buffer.from(restoreUpdate).toString('base64'))
  } catch (err) {
    console.error(`[restore:publish] failed for ${documentName} (non-fatal):`, err)
  }

  emit({ type: 'page.restored', tenantId: args.tenantId, pageId: args.pageId, fromRevisionId: args.revId, actorId: args.userId })
  return { documentName }
}

// Per-actor bulk revert: one forward restore to the revision just before the actor's latest
// contiguous run. Requires moderate or manage. Moderators hold `edit`, so restoreRevision's own gate
// passes. Refusals (409):
//   'not-latest'   someone else edited after the actor's run, and the client falls back to manual restore.
//   'not-a-run'    the run is a single revision. Reverting it in bulk would restore whatever older
//                  version precedes it, so 2+ revisions are required (same as the UI).
//   'no-baseline'  the run reaches the oldest visible revision, so there is nothing to restore to.
//   'no-revisions' nothing visible to revert.
// The run is re-derived here so a stale or forged client cannot widen the revert.
export async function revertActorRun(
  db: TenantDb,
  fga: OpenFgaClient,
  valkey: IORedis,
  storage: StorageDriver,
  args: { tenantId: string; pageId: string; actor: string; userId: string; plan: string },
): Promise<{ restoredToRevisionId: string; revertedCount: number }> {
  await requireModerate(fga, args.userId, args.pageId) // editors without moderate are refused
  await requireNotTrashed(db, args.pageId)
  // Same retention window as the history list, so a baseline hidden by retention gives 'no-baseline'.
  const revs = await db.sql<RevisionRow[]>`
    SELECT id, tenant_id, page_id, title, created_by, created_at
    FROM revisions WHERE page_id = ${args.pageId} AND created_at >= ${retentionCutoff(args.plan)}
    ORDER BY created_at DESC
  `
  if (revs.length === 0) throw Object.assign(new Error('no revisions to revert'), { statusCode: 409, reason: 'no-revisions' })
  if (revs[0]!.created_by !== args.actor) {
    throw Object.assign(new Error("the actor's revisions are not the latest run"), { statusCode: 409, reason: 'not-latest' })
  }
  let runLen = 0
  while (runLen < revs.length && revs[runLen]!.created_by === args.actor) runLen++
  // Match the UI guard: a single revision is not a run.
  if (runLen < 2) throw Object.assign(new Error('a single revision is not a run'), { statusCode: 409, reason: 'not-a-run' })
  const baseline = revs[runLen]
  if (!baseline) throw Object.assign(new Error('no revision precedes the run'), { statusCode: 409, reason: 'no-baseline' })
  await restoreRevision(db, fga, valkey, storage, {
    tenantId: args.tenantId, pageId: args.pageId, revId: baseline.id, userId: args.userId, plan: args.plan,
  })
  return { restoredToRevisionId: baseline.id, revertedCount: runLen }
}

// ── Fastify plugin ────────────────────────────────────────────────────────

export async function revisionsPlugin(app: FastifyInstance) {
  app.get<{ Params: { pageId: string }; Querystring: { limit?: string; cursor?: string } }>('/pages/:pageId/revisions', async (req, reply) => {
    const limit = Number.parseInt(req.query.limit ?? '', 10)
    const scope = `revisions:${req.params.pageId}`
    const cursor = openCursor(req.query.cursor, req.tenant.id, scope)
    const page = await listRevisions(req.db, app.fga, {
      pageId: req.params.pageId, userId: req.user.sub, plan: req.tenant.plan,
      ...(Number.isFinite(limit) ? { limit } : {}),
      ...(cursor ? { cursor } : {}),
    })
    const list = { ...page, nextCursor: sealNext(page.nextCursor, req.tenant.id, scope) }
    // Tell the UI whether older history is hidden by the plan.
    reply.header('X-Retention-Limited', String(await hasHiddenRevisions(req.db, { pageId: req.params.pageId, plan: req.tenant.plan })))
    return list
  })

  app.get<{ Params: { pageId: string; revId: string } }>('/pages/:pageId/revisions/:revId/content', async (req) => {
    return getRevisionContent(req.db, app.fga, app.storageDriver, { pageId: req.params.pageId, revId: req.params.revId, userId: req.user.sub, plan: req.tenant.plan })
  })

  app.post<{ Params: { pageId: string; revId: string } }>(
    '/pages/:pageId/revisions/:revId/restore',
    async (req, reply) => {
      try {
        await restoreRevision(req.db, app.fga, app.valkey, app.storageDriver, {
          tenantId: req.tenant.id,
          pageId: req.params.pageId,
          revId: req.params.revId,
          userId: req.user.sub,
          plan: req.tenant.plan,
        })
        return reply.code(204).send()
      } catch (e) {
        // Same convention as seat_limit.
        if ((e as { code?: string }).code === 'storage_quota') return problem(reply, 402, 'storage_quota', 'storage quota exceeded')
        throw e
      }
    },
  )

  // One-click revert of an actor's latest run. Member-only (no `config.guest`), with moderate/manage
  // checked in the service. A 409 carries a `reason` so the client can offer the manual path.
  app.post<{ Params: { pageId: string }; Body: { actor?: string } }>(
    '/pages/:pageId/revisions/revert-actor',
    async (req, reply) => {
      const actor = req.body?.actor ?? ''
      if (!/^(user|guest|anon):[^\s]+$/.test(actor)) {
        return problemFromLegacy(reply, 400, 'actor must be user:<sub>, guest:<id> or anon:<id>')
      }
      try {
        return await revertActorRun(req.db, app.fga, app.valkey, app.storageDriver, {
          tenantId: req.tenant.id, pageId: req.params.pageId, actor, userId: req.user.sub, plan: req.tenant.plan,
        })
      } catch (err) {
        const e = err as { statusCode?: number; reason?: string; message?: string }
        // `code` repeats `reason` in the field the web ApiError reads, so the UI can explain the refusal.
        if (e.statusCode === 409 && e.reason) return problem(reply, 409, e.reason, e.message ?? e.reason, { reason: e.reason })
        throw err
      }
    },
  )
}
