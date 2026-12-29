import { captureError } from '@wikistead/hooks'
import * as Y from 'yjs'
import type IORedis from 'ioredis'
import type { Sql } from 'postgres'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { deprecatedAlias } from '../api-version.js'
import type { OpenFgaClient } from '@openfga/sdk'
import { check, checkRelation, checkMemberAccess, filterAuthorized, writeTuples, deleteTuples, deleteObjectTuples, readObjectTuples, readObjectTuplesPage, readUserTuplesByType, requireTenantAdmin, isAlreadyConverged, runInAuthzScope, SYSTEM_SCOPE, currentAuthzScope } from '@wikistead/authz'
import { addGrants, removeGrants } from '../remove-grant.js'
import { emit } from '@wikistead/events'
import { getCachedTitleDict, setCachedTitleDict, titleDictGeneration, beginTitleDictFill, endTitleDictFill } from '../title-dict-cache.js'
import { getTreeConfirm, setTreeConfirm, getCachedBadge, setCachedBadge, invalidatePageBadge } from '../tree-confirm-cache.js'
import { docName } from '@wikistead/types'
import { parseFrontmatterBlock, resolveDirectiveRanges } from '@wikistead/macro-render'
import { enqueueOutbox, processOutboxAsync } from '../search/index.js'
import { DICT_CHANNEL_PREFIX } from '../search/outbox.js'
import type { SearchDriver } from '../search/index.js'
import { resolveAuthorIdentities, authorFields } from '../author-identity.js'
import { collectPageViewEvent } from '../analytics/sink.js'
import { resolveEntitlements } from '@wikistead/entitlements'
import type { StorageDriver } from '../storage/index.js'
import { enqueueStoragePurge } from '../storage/purge-outbox.js'
import { storeRevisionYdoc } from './revision-ydoc.js'
import { assertStorageQuotaNotExceeded } from '../storage-quota.js'
import { planAttachmentCopies, remapAttachmentRefs, insertAttachmentCopies, type PlannedCopy } from '../attachment-copy.js'
import { decodeYdocContent } from '../ydoc-content.js'
import { resolveTreePlaceholders, resolveGuestPlaceholders, PLACEHOLDER_NODE_MAX, type PlaceholderNode, type TreePage } from './tree-placeholders.js'
import { encodePlaceholderCursor, decodePlaceholderCursor, type PlaceholderCursorScope } from './tree-placeholders-cursor.js'
import { openCursor, sealNext, limitParam } from '../pagination-cursor.js'
import type { TenantDb } from '../db/index.js'
import { pool, registry, acquireTenantDb, listActiveTenantIds } from '../db/index.js'
import { flushDraft } from '../collab-flush.js'
import { displayName } from '../display-name.js'
import { countTodoTasks } from '../task-progress.js'
import { evaluatePublishAbuse } from '../abuse-filter.js'
import { getEffectiveAbusePolicyForSpace } from './abuse-config.js'
import { recordAbuseFlag } from './notifications.js'
import { LANGS, isKnownLang } from '../locale.js'
import { guestPublishRateAllowed, guestCreatePageRateAllowed } from '../abuse-rate.js'
import { groupGrantee, groupNameByFgaId, resolveGroupName } from '../auth/group-sync.js'
import { listAllGroupNames } from './spaces.js'
import { auditIfEntitled } from '../audit/sink.js'
import { resolveEmbed, EmbedDeniedError } from '../embed-resolve.js'
import { checkFrameability, EmbedFrameabilityDeniedError } from '../embed-frameability.js'
import { resolveTranscludeRef } from '../transclude-resolve.js'
import { renderPlantumlResult } from '../plantuml-render.js'
import { resolveTenantPlan, TENANT_PLAN_COLUMNS, type TenantPlanRow } from '../plan.js'
import { assertPageViewable } from '../page-view-gate.js'
import { revokeResourceShareLinks } from './share-links.js'
import { getTemplate } from './templates.js'
import { getSpaceInfo, searchMemberCandidates } from './spaces.js'
import { deletePinsForResources } from './pins.js'
import { fanOutFeedEvent, sweepWatchesForResources, sweepUnviewableWatches, autoWatchPage } from './notifications.js'
import { enqueueBodyMentions, kickMentionScan } from '../mention-scan.js'
import { enqueueWebhookOutbox } from './webhooks.js'
import { assertGranteeIsMember } from '../auth/member-principal.js'
import { requireBody } from './require-body.js'
import { extractFrontmatterIcon } from '../page-icon.js'
import { pageEventDisposition } from '../page-disposition.js'
import {
  PRIVATE_MARKERS, PUBLIC_GRANT, PARENT_CASCADING_LEAVES, hasPublicGrant, isEffectivelyPrivate, stripPublicGrant, writePrivateMarkers,
  lockPageRow, lockPageTree, reconcilePageParent, rescuePagesPointingInto, settlePageParent,
} from '../page-parent.js'
export { PARENT_CASCADING_LEAVES }
import { problem, problemFromLegacy, tooManyRequests } from '../problem.js'
import { API_RATE_LIMIT_WINDOW_S } from '../rate-limit.js'
import { maskLinkId } from '../log-url.js'

// Name a flag's actor like every other feed row: the guest's pseudonym when there is one, else the
// link. Keying on the link id alone would throttle per link, so one guest's refusal would mute the
// flags of everyone else editing through it.
function abuseActor(req: { guest?: { shareLinkId: string; anonId?: string | null } | null }, fallback: string): string {
  const g = req.guest
  if (!g) return fallback
  return g.anonId ?? `guest:${g.shareLinkId}` // the convention guestCreatePublishPage uses
}

// Normalise an admin-supplied external-embed allowlist into bare, lowercase hostnames, the form
// isAllowlistedEmbed matches. https is implied: the client only iframes https hosts.
export function normalizeEmbedProviders(input: unknown): string[] {
  const raw = Array.isArray(input) ? input : []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    let h = item.trim().toLowerCase()
    h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//, '') // strip scheme
    h = h.replace(/[/?#].*$/, '')                 // strip path/query/fragment
    h = h.replace(/:\d+$/, '')                     // strip a port
    h = h.replace(/^\.+/, '').replace(/\.+$/, '')   // strip leading/trailing dots
    if (!/^[a-z0-9.-]+$/.test(h) || !h.includes('.')) continue // must be a bare dotted hostname
    if (!seen.has(h)) { seen.add(h); out.push(h) }
  }
  return out
}

// Write the tenant's external-embed host allowlist (tenant admins only). Returns the normalised list.
export async function setEmbedProviders(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; userId: string; providers: unknown },
): Promise<string[]> {
  // A raw FGA check keeps the error 'forbidden'. requireTenantAdmin would change it to
  // 'admin only'.
  const { allowed } = await fga.check({ user: `user:${args.userId}`, relation: 'admin', object: `tenant:${args.tenantId}` })
  if (!allowed) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  const providers = normalizeEmbedProviders(args.providers)
  await db.sql`
    INSERT INTO tenant_settings (tenant_id, embed_providers, updated_at)
    VALUES (${args.tenantId}, ${db.sql.array(providers)}, now())
    ON CONFLICT (tenant_id) DO UPDATE SET embed_providers = ${db.sql.array(providers)}, updated_at = now()
  `
  emit({ type: 'tenant.embed_providers_updated', tenantId: args.tenantId, actorId: args.userId, count: providers.length })
  return providers
}

interface PageRow { id: string; tenant_id: string; space_id: string; parent_id: string | null; title: string; position: number; created_at: Date; updated_at: Date; has_unpublished_changes?: boolean; published?: boolean; created_by?: string | null; updated_by?: string | null; task_done?: number; task_total?: number; icon?: string | null; created_epoch?: string }

// `listBranch`/`listPagesFlat` keyset-page on `(position, created_at)` of the unfiltered last SQL
// row. The cursor carries only that pair, never an id: the last row may be one the caller cannot
// view, so its id would leak. `at` is postgres's own epoch text, because a JS Date from the driver
// truncates to milliseconds and sibling pages can be microseconds apart.
const branchScope = (spaceId: string, parentId: string | null): string => `branch:${spaceId}:${parentId ?? 'root'}`
const encodePositionCursor = (position: number, at: string): string => `${position}|${at}`
const decodePositionCursor = (c: string | undefined): { position: number; at: string } | null => {
  const sep = c?.lastIndexOf('|') ?? -1
  if (sep <= 0) return null
  const position = Number(c!.slice(0, sep))
  const at = c!.slice(sep + 1)
  // `at` is cast `::numeric` in SQL. Reject a tampered value here so it restarts instead of a 500.
  return Number.isFinite(position) && at !== '' && Number.isFinite(Number(at)) ? { position, at } : null
}
export interface Page { id: string; tenantId: string; spaceId: string; parentId: string | null; title: string; position: number; createdAt: Date; updatedAt: Date; capability?: 'view' | 'edit'; hasUnpublishedChanges?: boolean; published?: boolean; canManage?: boolean; canModerate?: boolean; canComment?: boolean; canTrash?: boolean; canShareLinks?: boolean; private?: boolean; privateInherited?: boolean; frozen?: 'full' | 'guests' | null; createdBy?: string | null; updatedBy?: string | null; taskDone?: number; taskTotal?: number; icon?: string | null;
  // Author display name/avatar, only on getPage. A null name means the client shows its own short label.
  createdByName?: string | null; createdByHasAvatar?: boolean; updatedByName?: string | null; updatedByHasAvatar?: boolean }
function toPage(r: PageRow): Page {
  // Optional columns default when the SELECT omitted them (the tree list skips authors and body).
  return { id: r.id, tenantId: r.tenant_id, spaceId: r.space_id, parentId: r.parent_id, title: r.title, position: r.position, createdAt: r.created_at, updatedAt: r.updated_at, hasUnpublishedChanges: r.has_unpublished_changes ?? false, published: r.published ?? false, createdBy: r.created_by ?? null, updatedBy: r.updated_by ?? null, taskDone: r.task_done ?? 0, taskTotal: r.task_total ?? 0, icon: r.icon ?? null }
}

// Fractional sibling ordering: front = min-1, end = max+1, between = midpoint, empty = 0.
// About 53 inserts into the same gap exhaust float precision. gapCollapsed detects that and
// rebalanceSiblings re-spreads the group.
function positionBetween(before: number | null, after: number | null): number {
  if (before == null && after == null) return 0
  if (before == null) return (after as number) - 1
  if (after == null) return before + 1
  return (before + after) / 2
}

// A gap is collapsed when the midpoint is not strictly between the two neighbours.
export function gapCollapsed(before: number | null, after: number | null): boolean {
  if (before == null || after == null) return false
  const mid = (before + after) / 2
  return !(before < mid && mid < after)
}

export const POSITION_STEP = 1024 // wide, power-of-two spacing → lots of future bisection room

// 1-based so nothing sits at 0.
export function spreadPositions(n: number): number[] {
  return Array.from({ length: n }, (_, i) => (i + 1) * POSITION_STEP)
}

// Re-spread a sibling group (minus `excludeId`, the page being moved) in its current order, using
// the same tie-break as listPages. Leaves updated_at alone: a respread is not a content edit.
export async function rebalanceSiblings(
  sql: Sql,
  spaceId: string,
  parentId: string | null,
  excludeId: string,
): Promise<{ id: string; position: number }[]> {
  const sibs = await sql<{ id: string }[]>`
    SELECT id FROM pages
    WHERE space_id = ${spaceId} AND parent_id IS NOT DISTINCT FROM ${parentId} AND id <> ${excludeId}
    ORDER BY position, created_at
  `
  const spread = spreadPositions(sibs.length)
  const out: { id: string; position: number }[] = []
  for (let i = 0; i < sibs.length; i++) {
    await sql`UPDATE pages SET position = ${spread[i]!} WHERE id = ${sibs[i]!.id}`
    out.push({ id: sibs[i]!.id, position: spread[i]! })
  }
  return out
}

// ── GFM task-checkbox helpers ─────────────────────────────────────
//
// These let the no-revision toggle endpoint check that a draft differs from the published snapshot
// by exactly one checkbox flip, so the path cannot be used to publish other content.
const TASK_MARKER = /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)\[([ xX])\](?=[ \t])/gm

// The markdown with every checkbox unchecked. Equal skeletons differ only in checkbox states.
function taskSkeleton(md: string): string {
  return md.replace(TASK_MARKER, (_m, lead: string) => `${lead}[ ]`)
}

function taskStates(md: string): boolean[] {
  const states: boolean[] = []
  for (const m of md.matchAll(TASK_MARKER)) states.push(m[2] !== ' ')
  return states
}

// The ordered task labels. Unlike taskSkeleton this ignores the surrounding prose, which a restore
// legitimately changes.
const TASK_LINE = /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)\[[ xX]\][ \t](.*)$/gm
function taskLabels(md: string): string[] {
  const out: string[] = []
  for (const m of md.matchAll(TASK_LINE)) out.push(m[2].trimEnd())
  return out
}

// On restore, keep the current checkbox states when the task list is unchanged (same labels, same
// order) so restoring prose does not revert task progress. Otherwise the target's states stand,
// since an ordinal overlay would mis-map.
export function reconcileTaskChecks(currentMd: string, targetMd: string): string {
  const cur = taskLabels(currentMd)
  const tgt = taskLabels(targetMd)
  if (cur.length !== tgt.length || !cur.every((l, i) => l === tgt[i])) return targetMd // composition differs → fallback
  const states = taskStates(currentMd)
  let i = 0
  return targetMd.replace(TASK_MARKER, (_m, lead: string) => `${lead}[${states[i++] ? 'x' : ' '}]`)
}

// ── Service functions ─────────────────────────────────────────────────────

// Create a page. The search outbox row is written in the same transaction. Indexing runs after
// commit so the API does not depend on Meilisearch being up.
export async function createPage(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { tenantId: string; spaceId: string; userId: string; title?: string; parentId?: string | null; fromPageId?: string | null; templateId?: string | null;
    // Without a plan the quota check is skipped. Every request path supplies one.
    plan?: string;
    // Body for the server-written Getting started page. Never forwarded from a request.
    seedMd?: string | null;
    // Body composed by trusted server code (the public-page copy). Never forwarded from a request,
    // or a caller could seed any draft with anything.
    seedMarkdown?: string | null;
    // An extra write inside the create transaction (e.g. setting spaces.home_page_id). A throw rolls
    // the insert back. Runs before the FGA writes.
    onCreatedInTx?: (tx: Parameters<Parameters<TenantDb['tx']>[0]>[0], pageId: string) => Promise<void>;
    // Required for a duplicate or a page from a template whose body shows files: each one is copied
    // onto the new page, so the new page does not depend on the source surviving.
    storage?: StorageDriver },
): Promise<Page> {
  // Check the destination before resolving any template, so templateId/fromPageId cannot bypass it.
  const canEdit = await check(fga, `user:${args.userId}`, 'edit', { type: 'space', id: args.spaceId })
  if (!canEdit) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  // Checked here so duplicate/template/import/MCP creates are all covered. 'managers' only narrows.
  const [policyRow] = await db.sql<[{ page_creation_policy: string }?]>`
    SELECT page_creation_policy FROM spaces WHERE id = ${args.spaceId}`
  if (policyRow?.page_creation_policy === 'managers') {
    const canManage = await check(fga, `user:${args.userId}`, 'manage', { type: 'space', id: args.spaceId })
    if (!canManage) throw Object.assign(new Error('page creation is restricted to space managers'), { statusCode: 403, code: 'page_creation_policy', reason: 'page_creation_policy' })
  }
  if (args.plan) await assertStorageQuotaNotExceeded(db, args.tenantId, args.plan)

  // Seed the draft from a template or (duplicate) a viewable page's published body. Both return 404
  // when the caller cannot view the source, so its existence is not revealed.
  let seedMd: string | null = null
  let seedTitle = args.title
  if (args.templateId) {
    const tpl = await getTemplate(db, fga, { userId: args.userId, id: args.templateId })
    if (!tpl) throw Object.assign(new Error('template not found'), { statusCode: 404 }) // hide existence
    seedMd = tpl.body
    if (seedTitle == null || seedTitle === '') seedTitle = tpl.name
  } else if (args.fromPageId) {
    const canViewSrc = await check(fga, `user:${args.userId}`, 'view', { type: 'page', id: args.fromPageId })
    if (!canViewSrc) throw Object.assign(new Error('template not found'), { statusCode: 404 }) // hide existence
    const [src] = await db.sql<{ published_md: string | null }[]>`SELECT published_md FROM pages WHERE id = ${args.fromPageId}`
    seedMd = src?.published_md ?? null
  } else if (args.seedMd ?? args.seedMarkdown) {
    seedMd = args.seedMd ?? args.seedMarkdown ?? null
  }
  // A copied body gets its own copies of the files it shows. Only these two paths copy a body
  // the caller did not write; the trusted seeds above bring their own files.
  let attachmentCopies: PlannedCopy[] = []
  if (seedMd && (args.templateId || args.fromPageId)) {
    attachmentCopies = await planAttachmentCopies(db, fga, { subject: `user:${args.userId}`, md: seedMd })
    if (attachmentCopies.length > 0) {
      if (!args.storage) throw new Error('createPage: a storage driver is required to copy the files a duplicated body shows')
      seedMd = remapAttachmentRefs(seedMd, new Map(attachmentCopies.map((c) => [c.fromId, c.toId])))
    }
  }

  const parentId = args.parentId ?? null
  if (parentId) {
    const [p] = await db.sql<{ space_id: string; deleted_at: Date | null }[]>`SELECT space_id, deleted_at FROM pages WHERE id = ${parentId}`
    // Trashed and unviewable parents get the same error as absent ones, so a private folder or
    // someone else's draft is not confirmed.
    if (!p || p.deleted_at || p.space_id !== args.spaceId
      || !(await check(fga, `user:${args.userId}`, 'view', { type: 'page', id: parentId }))) throw Object.assign(new Error('parent not in space'), { statusCode: 400 })
    // The space home is a leaf, which keeps the `_home.md` flat export lossless.
    const [homeRow] = await db.sql<[{ home_page_id: string | null }?]>`SELECT home_page_id FROM spaces WHERE id = ${args.spaceId}`
    if (homeRow?.home_page_id === parentId) throw Object.assign(new Error('the space home is a leaf (v1) — pages cannot be created under it'), { statusCode: 400 })
    // Cap depth so the inherited-authz parent chain stays within OpenFGA's resolution-depth limit.
    if ((await ancestorDepth(db.sql, parentId)) + 1 > MAX_PAGE_DEPTH) {
      throw Object.assign(new Error(`max nesting depth (${MAX_PAGE_DEPTH}) exceeded`), { statusCode: 400 })
    }
  }
  const [{ pos }] = await db.sql<[{ pos: number | null }]>`
    SELECT MAX(position) AS pos FROM pages
    WHERE space_id = ${args.spaceId} AND parent_id IS NOT DISTINCT FROM ${parentId}
  `
  const position = positionBetween(pos, null)

  let outboxId!: string
  const row = await db.tx(async (tx) => {
    const [r] = await tx<PageRow[]>`
      INSERT INTO pages (tenant_id, space_id, parent_id, title, position, created_by)
      VALUES (${args.tenantId}, ${args.spaceId}, ${parentId}, ${seedTitle ?? ''}, ${position}, ${args.userId})
      RETURNING id, tenant_id, space_id, parent_id, title, position, created_at, updated_at
    `
    if (args.onCreatedInTx) await args.onCreatedInTx(tx, r!.id)
    if (attachmentCopies.length > 0) await insertAttachmentCopies(tx, args.storage!, { tenantId: args.tenantId, pageId: r!.id, copies: attachmentCopies })
    await autoWatchPage(tx, { tenantId: args.tenantId, memberSub: args.userId, pageId: r!.id })
    // A new page is a draft: no `page#space` tuple yet, so space members do not inherit access.
    // The creator gets manage_direct, and publishPage writes `page#space`.
    await writeTuples(fga, [
      { user: `user:${args.userId}`, relation: 'manage_direct', object: `page:${r.id}` },
      // A new page is a leaf, so this cannot introduce a parent cycle.
      ...(parentId ? [{ user: `page:${parentId}`, relation: 'parent', object: `page:${r.id}` }] : []),
    ])
    // Collab loads pages.ydoc on connect. The canonical Y.Text is 'content'.
    if (seedMd) {
      const doc = new Y.Doc()
      doc.getText('content').insert(0, seedMd)
      await tx`UPDATE pages SET ydoc = ${Buffer.from(Y.encodeStateAsUpdate(doc))} WHERE id = ${r.id}`
    }
    outboxId = await enqueueOutbox(tx, { tenantId: args.tenantId, pageId: r.id, operation: 'upsert' })
    return r
  })
  const page = toPage(row as PageRow)
  processOutboxAsync(driver, outboxId, { tenantId: args.tenantId, pageId: page.id, operation: 'upsert' })
  emit({ type: 'page.created', tenantId: args.tenantId, pageId: page.id, spaceId: args.spaceId, actorId: args.userId })
  return page
}

// A space-edit-link guest creates a page, published immediately. A guest cannot own a draft (drafts
// are creator-only via manage_direct, and a share link has no per-guest identity), so the row,
// `page#space`, the published markers and an empty snapshot are written together. Attribution uses
// the guest's anon id, and the page always starts empty.
export async function guestCreatePublishPage(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  storage: StorageDriver,
  args: { tenantId: string; spaceId: string; shareLinkId: string; anonId?: string; title?: string; parentId?: string | null; plan?: string },
): Promise<Page> {
  const subject = `share_link:${args.shareLinkId}`
  const createdBy = args.anonId ?? `guest:${args.shareLinkId}`
  const context = { current_time: new Date().toISOString() }
  const canEdit = await check(fga, subject, 'edit', { type: 'space', id: args.spaceId }, context)
  if (!canEdit) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  // A guest is never a space manager, so 'managers' closes guest creation outright.
  const [guestPolicyRow] = await db.sql<[{ page_creation_policy: string }?]>`
    SELECT page_creation_policy FROM spaces WHERE id = ${args.spaceId}`
  if (guestPolicyRow?.page_creation_policy === 'managers') {
    throw Object.assign(new Error('page creation is restricted to space managers'), { statusCode: 403, code: 'page_creation_policy', reason: 'page_creation_policy' })
  }
  if (args.plan) await assertStorageQuotaNotExceeded(db, args.tenantId, args.plan)

  const parentId = args.parentId ?? null
  if (parentId) {
    // The guest must be able to view the parent, or it could probe private or draft page ids.
    const canViewParent = await check(fga, subject, 'view', { type: 'page', id: parentId }, context)
    if (!canViewParent) throw Object.assign(new Error('not found'), { statusCode: 404 })
    const [p] = await db.sql<{ space_id: string }[]>`SELECT space_id FROM pages WHERE id = ${parentId}`
    if (!p || p.space_id !== args.spaceId) throw Object.assign(new Error('parent not in space'), { statusCode: 400 })
    if ((await ancestorDepth(db.sql, parentId)) + 1 > MAX_PAGE_DEPTH) {
      throw Object.assign(new Error(`max nesting depth (${MAX_PAGE_DEPTH}) exceeded`), { statusCode: 400 })
    }
  }
  const [{ pos }] = await db.sql<[{ pos: number | null }]>`
    SELECT MAX(position) AS pos FROM pages
    WHERE space_id = ${args.spaceId} AND parent_id IS NOT DISTINCT FROM ${parentId}
  `
  const position = positionBetween(pos, null)

  // Write to storage before the tx so a put failure leaves no dangling row.
  const emptyYdoc = Buffer.from(Y.encodeStateAsUpdate(new Y.Doc()))
  const ydocKey = await storeRevisionYdoc(storage, args.tenantId, emptyYdoc)
  const listSnapshot = JSON.stringify({ v: 1, blocks: [] }) // empty content has no ::: list directives

  let outboxId!: string
  let revisionId!: string
  const row = await db.tx(async (tx) => {
    const [r] = await tx<PageRow[]>`
      INSERT INTO pages (tenant_id, space_id, parent_id, title, position, created_by,
                         published_md, published_at, has_unpublished_changes, task_done, task_total, published_query_snapshot)
      VALUES (${args.tenantId}, ${args.spaceId}, ${parentId}, ${args.title ?? ''}, ${position}, ${createdBy},
              ${''}, now(), false, 0, 0, ${listSnapshot}::jsonb)
      RETURNING id, tenant_id, space_id, parent_id, title, position, created_at, updated_at,
                (published_at IS NOT NULL) AS published, created_by, has_unpublished_changes, task_done, task_total, icon
    `
    const [rev] = await tx<[{ id: string }]>`
      INSERT INTO revisions (tenant_id, page_id, ydoc_key, title, created_by, size_bytes)
      VALUES (${args.tenantId}, ${r.id}, ${ydocKey}, ${r.title}, ${createdBy}, ${emptyYdoc.byteLength})
      RETURNING id
    `
    revisionId = rev.id
    await tx`UPDATE pages SET published_revision_id = ${rev.id} WHERE id = ${r.id}`
    // Inside the tx: an FGA failure rolls the row back, so the page is never an unreachable draft.
    await writeTuples(fga, [
      { user: `space:${args.spaceId}`, relation: 'space', object: `page:${r.id}` },
      ...PUBLISHED_MARKERS(r.id),
      ...(parentId ? [{ user: `page:${parentId}`, relation: 'parent', object: `page:${r.id}` }] : []),
    ])
    outboxId = await enqueueOutbox(tx, { tenantId: args.tenantId, pageId: r.id, operation: 'upsert' })
    await enqueueWebhookOutbox(tx, { tenantId: args.tenantId, eventType: 'page.published', payload: { pageId: r.id, revisionId: rev.id, actorId: createdBy, occurredAt: new Date().toISOString() } })
    await fanOutFeedEvent(tx, { tenantId: args.tenantId, eventType: 'page.published', pageId: r.id, spaceId: args.spaceId, actor: createdBy, publishedAt: new Date(), shareLinkId: args.shareLinkId, revisionId: rev.id })
    return r
  })
  const page = toPage(row as PageRow)
  processOutboxAsync(driver, outboxId, { tenantId: args.tenantId, pageId: page.id, operation: 'upsert' })
  emit({ type: 'page.created', tenantId: args.tenantId, pageId: page.id, spaceId: args.spaceId, actorId: createdBy })
  emit({ type: 'page.published', tenantId: args.tenantId, pageId: page.id, revisionId, actorId: createdBy })
  return page
}

// List the pages in a space the subject ("user:<sub>" or "share_link:<id>") may view. RLS only
// isolates tenants, so each page is confirmed against OpenFGA before its title is returned.
// `context` carries current_time for an expiring guest link.
export async function listPages(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { spaceId: string; subject: string; context?: { current_time: string }; firstN?: number },
): Promise<Page[]> {
  // The home renders at the space root, so the tree skips it. Pins, search and overview include it.
  const rows = await db.sql<PageRow[]>`
    SELECT p.id, p.tenant_id, p.space_id, p.parent_id, p.title, p.position, p.created_at, p.updated_at,
           p.has_unpublished_changes, (p.published_at IS NOT NULL) AS published, p.task_done, p.task_total, p.icon
    FROM pages p JOIN spaces s ON s.id = p.space_id
    WHERE p.space_id = ${args.spaceId} AND p.deleted_at IS NULL
      AND (s.home_page_id IS NULL OR p.id != s.home_page_id)
    ORDER BY p.position, p.created_at
  `
  // The first paint waits on this, so the confirm runs in 4 parallel lanes like the title dictionary.
  // The confirm set is cached per (tenant, viewer, space) for a few seconds (see tree-confirm-cache), and
  // pages created since are confirmed as a delta, never assumed.
  const tenantId = rows[0]?.tenant_id
  // Guests skip the cache: link revocation does not go through the reindex outbox, so nothing would
  // invalidate it, and the key has no current_time for expiring links. Space-confined API keys skip
  // it too, since the key is the owner's subject and the confinement is not part of it.
  const cacheable = !!tenantId && !args.subject.startsWith('share_link:') && !args.context
    && currentAuthzScope()?.restriction == null
  const cached = cacheable ? getTreeConfirm(tenantId!, args.subject, args.spaceId) : undefined
  // `firstN` asks for a partial first paint: only the first N rows in display order are confirmed,
  // badges are skipped, and the cache is not written (a partial set must not pass as the full one).
  // A warm full cache is cheaper, so it is served instead.
  if (args.firstN != null && !(cached && rows.every((r) => cached.has(r.id)))) {
    const firstIds = dfsOrder(rows).slice(0, Math.max(1, args.firstN))
    const allowedFirst = await filterAuthorized(fga, args.subject, 'view', firstIds, args.context, 'page', 4)
    const visibleFirst = rows.filter((r) => allowedFirst.has(r.id))
    return visibleFirst.map((r) => ({ ...toPage(r), private: false, frozen: null }))
  }
  let allowed: Set<string>
  if (cached) {
    const delta = rows.filter((r) => !cached.has(r.id))
    const deltaAllowed = delta.length > 0
      ? await filterAuthorized(fga, args.subject, 'view', delta.map((r) => r.id), args.context, 'page', 4)
      : new Set<string>()
    for (const r of delta) cached.set(r.id, deltaAllowed.has(r.id))
    allowed = new Set(rows.filter((r) => cached.get(r.id) === true).map((r) => r.id))
  } else {
    const gen = tenantId ? titleDictGeneration(tenantId) : undefined
    allowed = await filterAuthorized(fga, args.subject, 'view', rows.map((r) => r.id), args.context, 'page', 4)
    if (cacheable) setTreeConfirm(tenantId!, args.subject, args.spaceId, new Map(rows.map((r) => [r.id, allowed.has(r.id)])), Date.now(), gen)
  }
  const visible = rows.filter((r) => allowed.has(r.id))
  // Private and frozen badges, from one bounded tuple read per page so the tree does not flood the
  // checker. A read fault shows no badge. Badges share the short cache.
  const badges = await mapBounded(visible, 16, async (r) => {
    const hit = tenantId ? getCachedBadge(tenantId, r.id) : undefined
    if (hit) return hit
    const fresh = await readPageBadges(fga, r.id).catch(() => ({ private: false, frozen: null as PageFreezeLevel | null }))
    if (tenantId) setCachedBadge(tenantId, r.id, fresh)
    return fresh
  })
  return visible.map((r, i) => ({ ...toPage(r), private: badges[i]!.private, frozen: badges[i]!.frozen }))
}

// The sidebar's display order: a DFS with siblings in (position, created_at) order, as the client
// lays them out. Rows whose parent is missing from the set count as roots, matching the client.
function dfsOrder(rows: readonly PageRow[]): string[] {
  const byParent = new Map<string | null, PageRow[]>()
  const ids = new Set(rows.map((r) => r.id))
  for (const r of rows) {
    const key = r.parent_id != null && ids.has(r.parent_id) ? r.parent_id : null
    const list = byParent.get(key)
    if (list) list.push(r)
    else byParent.set(key, [r])
  }
  const out: string[] = []
  const walk = (parent: string | null) => {
    for (const r of byParent.get(parent) ?? []) {
      out.push(r.id)
      walk(r.id)
    }
  }
  walk(null)
  return out
}

// Run `fn` over `items` with at most `limit` in flight, preserving order.
async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

// Same answers as readPagePrivate/readPageFrozen from one read. Paginated so a page with many
// direct grants cannot push a marker past the first page of results.
async function readPageBadges(fga: OpenFgaClient, pageId: string): Promise<{ private: boolean; frozen: PageFreezeLevel | null }> {
  const relations = new Set<string>()
  let continuationToken: string | undefined
  do {
    const res = await fga.read({ object: `page:${pageId}` }, continuationToken ? { continuationToken } : undefined)
    for (const { key } of res.tuples ?? []) {
      if (key) relations.add(`${key.relation}@${key.user}`)
    }
    continuationToken = res.continuation_token || undefined
  } while (continuationToken)
  return {
    private: relations.has('private@user:*'),
    frozen: relations.has('frozen@user:*') ? 'full' : relations.has('frozen_guests@share_link:*') ? 'guests' : null,
  }
}

export async function getPage(db: TenantDb, fga: OpenFgaClient, args: { pageId: string; userId: string }): Promise<Page> {
  // `capability` only decides whether the UI offers Edit. The collab server re-checks per document.
  const access = await checkMemberAccess(fga, args.userId, { type: 'page', id: args.pageId })
  // No view access returns 404 like a missing page, so the page's existence is not revealed.
  // Edit/manage operations keep their 403s.
  if (!access) throw Object.assign(new Error('not found'), { statusCode: 404 })
  const [row] = await db.sql<PageRow[]>`
    SELECT id, tenant_id, space_id, parent_id, title, position, created_at, updated_at, has_unpublished_changes,
           created_by, updated_by, (published_at IS NOT NULL) AS published, icon
    FROM pages WHERE id = ${args.pageId}
  `
  if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })
  // The can* flags only drive UI affordances. Each action's route re-checks FGA.
  const canManage = await check(fga, `user:${args.userId}`, 'manage', { type: 'page', id: args.pageId })
  const canModerate = canManage || (await check(fga, `user:${args.userId}`, 'moderate', { type: 'page', id: args.pageId }))
  // Edit alone does not imply comment.
  const canComment = await check(fga, `user:${args.userId}`, 'comment', { type: 'page', id: args.pageId })
  const canTrash = canManage || (await check(fga, `user:${args.userId}`, 'trash', { type: 'page', id: args.pageId }))
  const canShareLinks = canManage || (await check(fga, `user:${args.userId}`, 'linkShare', { type: 'page', id: args.pageId }))
  const privacy = await privacyOf(fga, args.pageId, row.parent_id)
  // Shown to any viewer: freezing only removes access, so the flag reveals nothing.
  const frozen = await readPageFrozen(fga, args.pageId)
  // The author subs are server-stored and resolved on the caller's RLS handle, so cross-tenant or
  // deleted authors come back null.
  const authorIds = await resolveAuthorIdentities(db, [row.created_by, row.updated_by].filter((s): s is string => s != null))
  const createdByA = authorFields(authorIds, row.created_by)
  const updatedByA = authorFields(authorIds, row.updated_by)
  return { ...toPage(row), capability: access.readOnly ? 'view' : 'edit', canManage, canModerate, canComment, canTrash, canShareLinks, ...privacy, frozen,
    createdByName: createdByA.name, createdByHasAvatar: createdByA.hasAvatar, updatedByName: updatedByA.name, updatedByHasAvatar: updatedByA.hasAvatar }
}

// Rename a page. Members and edit-link guests both pass (guests create "Untitled" pages).
export async function updatePage(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { pageId: string; userId?: string; guest?: { shareLinkId: string; anonId?: string }; title: string },
): Promise<Page> {
  const subject = args.userId ? `user:${args.userId}` : `share_link:${args.guest!.shareLinkId}`
  const context = args.userId ? undefined : { current_time: new Date().toISOString() }
  const canEdit = await check(fga, subject, 'edit', { type: 'page', id: args.pageId }, context)
  if (!canEdit) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  // A space home's title is derived from the space name. The UI hides rename too, and this enforces it.
  const [homeOf] = await db.sql<[{ id: string }?]>`SELECT id FROM spaces WHERE home_page_id = ${args.pageId}`
  if (homeOf) throw Object.assign(new Error('the home page title is derived from the space name'), { statusCode: 400 })
  const title = displayName(args.title, 'title')

  let outboxId!: string
  const row = await db.tx(async (tx) => {
    const [r] = await tx<PageRow[]>`
      UPDATE pages SET title = ${title}, updated_at = now()
      WHERE id = ${args.pageId}
      RETURNING id, tenant_id, space_id, parent_id, title, position, created_at, updated_at
    `
    if (!r) throw Object.assign(new Error('not found'), { statusCode: 404 })
    outboxId = await enqueueOutbox(tx, { tenantId: r.tenant_id, pageId: args.pageId, operation: 'upsert' })
    return r
  })
  const page = toPage(row as PageRow)
  processOutboxAsync(driver, outboxId, { tenantId: page.tenantId, pageId: page.id, operation: 'upsert' })
  emit({ type: 'page.renamed', tenantId: page.tenantId, pageId: page.id, actorId: args.userId ?? args.guest!.anonId ?? `guest:${args.guest!.shareLinkId}` })
  return page
}

// Publish: promote the draft (pages.ydoc) to the published snapshot that viewers, search, export
// and public render read, and record it as a revision. The tx commits before the async reindex and
// emit, so a failure leaves no half-published state.
export async function publishPage(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  storage: StorageDriver,
  // subject is the FGA principal. createdBy attributes the revision ("user:<sub>" | "guest:<id>").
  // context carries current_time for guest links. onAbuseReject optionally records a patrol flag.
  // `mentions` enables body-mention notifications. The importer leaves it off (an imported body is
  // not the importer's words) and guests never mention.
  args: { pageId: string; subject: string; createdBy: string; plan?: string; context?: { current_time: string }; onAbuseReject?: (reason: string, spaceId: string) => void; mentions?: { valkey: IORedis } },
): Promise<{ publishedAt: Date | null; revisionId: string | null; noop: boolean; mentionsNotNotified: number }> {
  // Every edit holder can publish, and publish-only grants pass too.
  const canPublish = await check(fga, args.subject, 'publish', { type: 'page', id: args.pageId }, args.context)
  if (!canPublish) throw Object.assign(new Error('forbidden'), { statusCode: 403 })

  const [draft] = await db.sql<[{ tenant_id: string; space_id: string; ydoc: Buffer | null; title: string; published_md: string | null; published_at: Date | null; published_revision_id: string | null }]>`
    SELECT tenant_id, space_id, ydoc, title, published_md, published_at, published_revision_id FROM pages WHERE id = ${args.pageId}
  `
  if (!draft) throw Object.assign(new Error('not found'), { statusCode: 404 })
  const md = decodeYdocContent(draft.ydoc)

  // Abuse filter: the tenant policy combined with the space's stricter additions (a space can only
  // tighten the tenant's). A rejection is a 422 and leaves the draft untouched.
  const effective = await getEffectiveAbusePolicyForSpace(db, draft.space_id)
  if (effective.shrinkRatio != null || effective.bannedWords.length > 0) {
    const verdict = evaluatePublishAbuse(draft.published_md, md, effective)
    if (!verdict.ok) {
      // Repeated refusals are a vandalism signal for patrol.
      args.onAbuseReject?.(verdict.reason, draft.space_id)
      throw Object.assign(new Error('publish rejected by the abuse filter'), { statusCode: 422, reason: verdict.reason })
    }
  }

  // Bake the anonymous snapshot of this page's `:::tagged`/`:::children` blocks, resolved as
  // `user:anonymous`. Refreshed on every publish, including no-ops, because the lists depend on
  // other pages' state.
  const listSnapshot = JSON.stringify(await bakeListSnapshot(db, fga, { pageId: args.pageId, md }))

  // Unchanged text creates no revision, so just clear the over-approximated dirty flag. Still ensure
  // page#space, which repairs a previous publish whose FGA write failed.
  if (md === draft.published_md) {
    await db.sql`UPDATE pages SET has_unpublished_changes = false, published_query_snapshot = ${listSnapshot}::jsonb WHERE id = ${args.pageId}`
    const wrote = await ensurePageSpaceLink(fga, args.pageId, draft.space_id)
    if (wrote) {
      const oid = await db.tx(async (tx) => enqueueOutbox(tx, { tenantId: draft.tenant_id, pageId: args.pageId, operation: 'upsert' }))
      processOutboxAsync(driver, oid, { tenantId: draft.tenant_id, pageId: args.pageId, operation: 'upsert' })
    }
    return { publishedAt: draft.published_at, revisionId: draft.published_revision_id, noop: true, mentionsNotNotified: 0 }
  }

  if (args.plan) await assertStorageQuotaNotExceeded(db, draft.tenant_id, args.plan)

  const ydocBuf = draft.ydoc ?? Buffer.from(Y.encodeStateAsUpdate(new Y.Doc()))
  // Store before the tx so a put failure leaves no row with a dangling key.
  const ydocKey = await storeRevisionYdoc(storage, draft.tenant_id, ydocBuf)

  let outboxId!: string
  let revisionId!: string
  let publishedAt!: Date
  let mentionOutboxId: string | null = null
  let mentionsNotNotified = 0
  await db.tx(async (tx) => {
    // Read the previous published text under a row lock: it is the baseline for "newly mentioned",
    // and two concurrent publishes diffing against the same copy would both notify the same person.
    const [locked] = await tx<[{ published_md: string | null }?]>`SELECT published_md FROM pages WHERE id = ${args.pageId} FOR UPDATE`
    const [rev] = await tx<[{ id: string }]>`
      INSERT INTO revisions (tenant_id, page_id, ydoc_key, title, created_by, size_bytes)
      VALUES (${draft.tenant_id}, ${args.pageId}, ${ydocKey}, ${draft.title}, ${args.createdBy}, ${ydocBuf.byteLength})
      RETURNING id
    `
    revisionId = rev.id
    const tp = countTodoTasks(md)
    const [p] = await tx<[{ published_at: Date }]>`
      UPDATE pages SET published_md = ${md}, published_revision_id = ${rev.id}, published_at = now(),
        has_unpublished_changes = false, updated_by = ${args.createdBy.replace(/^user:/, '')},
        task_done = ${tp.done}, task_total = ${tp.total}, icon = ${extractFrontmatterIcon(md)}, published_query_snapshot = ${listSnapshot}::jsonb
      WHERE id = ${args.pageId}
      RETURNING published_at
    `
    publishedAt = p.published_at
    // Derived link and tag indexes move in the same tx as published_md.
    await syncPageLinks(tx, draft.tenant_id, args.pageId, md)
    await syncPageTags(tx, draft.tenant_id, args.pageId, md)
    // Members watch pages they publish. Guests have no member row.
    if (args.createdBy.startsWith('user:')) {
      await autoWatchPage(tx, { tenantId: draft.tenant_id, memberSub: args.createdBy.slice('user:'.length), pageId: args.pageId })
    }
    outboxId = await enqueueOutbox(tx, { tenantId: draft.tenant_id, pageId: args.pageId, operation: 'upsert' })
    // In the tx so a crash after commit still delivers. The drain filters private pages and drafts
    // at send time, by which point page#space has been written below.
    await enqueueWebhookOutbox(tx, { tenantId: draft.tenant_id, eventType: 'page.published', payload: { pageId: args.pageId, revisionId, actorId: args.createdBy, occurredAt: new Date().toISOString() } })
    // A guest's subject is its share link, which the moderation queue can revoke.
    const shareLinkId = args.subject.startsWith('share_link:') ? args.subject.slice('share_link:'.length) : null
    await fanOutFeedEvent(tx, { tenantId: draft.tenant_id, eventType: 'page.published', pageId: args.pageId, spaceId: draft.space_id, actor: args.createdBy, publishedAt, shareLinkId, revisionId: rev.id })
    // Members only: a guest's publish never mentions, whatever the text says.
    if (args.mentions && args.createdBy.startsWith('user:') && args.subject.startsWith('user:')) {
      const r = await enqueueBodyMentions(tx, {
        tenantId: draft.tenant_id, pageId: args.pageId, revisionId: rev.id, actorSub: args.createdBy.slice('user:'.length),
        previousMd: locked?.published_md ?? null, nextMd: md, valkey: args.mentions.valkey,
      })
      mentionOutboxId = r.outboxId
      mentionsNotNotified = r.notNotified
    }
  })
  // After commit, release space inheritance, then reindex. If the FGA write fails the page stays
  // gated (fail-closed) and re-publishing repairs it.
  await ensurePageSpaceLink(fga, args.pageId, draft.space_id)
  processOutboxAsync(driver, outboxId, { tenantId: draft.tenant_id, pageId: args.pageId, operation: 'upsert' })
  // After page#space so a first publish's space members pass the view check. Never fails the
  // publish. The worker finishes anything left over.
  if (mentionOutboxId) await kickMentionScan(fga, mentionOutboxId)
  emit({ type: 'page.published', tenantId: draft.tenant_id, pageId: args.pageId, revisionId, actorId: args.createdBy })
  return { publishedAt, revisionId, noop: false, mentionsNotNotified }
}

// Flush the live draft, publish, and record an abuse-filter refusal for moderators. Used by the
// HTTP route, MCP and the assistant. Without the flush, publishPage would miss text still inside
// the collab debounce.
export async function flushAndPublishPage(
  deps: { db: TenantDb; fga: OpenFgaClient; driver: SearchDriver; storage: StorageDriver; valkey: IORedis },
  // abuseActor differs from createdBy only for guests.
  args: { tenantId: string; pageId: string; subject: string; createdBy: string; plan?: string; context?: { current_time: string }; abuseActor?: string; shareLinkId?: string | null; mentions?: boolean },
): Promise<Awaited<ReturnType<typeof publishPage>>> {
  // Best-effort and bounded. A no-op when collab is not running.
  await flushDraft(deps.valkey, docName(args.tenantId, args.pageId))
  // Awaited before responding: after onResponse releases the tenant connection, RLS would refuse
  // the write.
  let rejected: { reason: string; spaceId: string } | null = null
  try {
    return await publishPage(deps.db, deps.fga, deps.driver, deps.storage, {
      pageId: args.pageId, subject: args.subject, createdBy: args.createdBy, plan: args.plan, context: args.context,
      ...(args.mentions ? { mentions: { valkey: deps.valkey } } : {}),
      onAbuseReject: (reason, spaceId) => { rejected = { reason, spaceId } },
    })
  } catch (e) {
    if (rejected) {
      const r: { reason: string; spaceId: string } = rejected
      await recordAbuseFlag(deps.valkey, deps.db, {
        tenantId: args.tenantId,
        eventType: r.reason === 'banned_content' ? 'abuse.publish_rejected_banned' : 'abuse.publish_rejected_mass_delete',
        pageId: args.pageId, spaceId: r.spaceId, actor: args.abuseActor ?? args.createdBy,
        linkId: args.shareLinkId ?? null,
        // publishPage already passed its edit check before rejecting the content.
        authorize: async () => true,
      })
    }
    throw e
  }
}

// Fold checkbox flips into the published page without creating a revision, so ticks do not flood
// history. The client has already flipped the box in the live draft over collab. The route flushes
// it, and this copies it to published_md. Requires `edit`, and any non-checkbox difference between
// draft and published is refused (409) so this path cannot publish other content.
export async function toggleTask(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  // `to` is the state the box is moving to (not the widget's pre-click `checked`). Optional for
  // older clients.
  args: { pageId: string; subject: string; createdBy: string; index: number; to?: boolean; context?: { current_time: string } },
): Promise<{ publishedAt: Date | null }> {
  const canEdit = await check(fga, args.subject, 'edit', { type: 'page', id: args.pageId }, args.context)
  if (!canEdit) throw Object.assign(new Error('forbidden'), { statusCode: 403 })

  // Read, check and fold under a per-page advisory lock. Toggles can overlap, and an unlocked read
  // would let the slower fold commit a stale snapshot and drop the other's flip.
  let tenantId!: string
  let draftMd!: string
  let draftStates!: boolean[]
  let outboxId!: string
  let publishedAt!: Date
  await db.tx(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`task:${args.pageId}`})::bigint)`
    const [page] = await tx<[{ tenant_id: string; ydoc: Buffer | null; published_md: string | null; published_at: Date | null }]>`
      SELECT tenant_id, ydoc, published_md, published_at FROM pages WHERE id = ${args.pageId}
    `
    if (!page) throw Object.assign(new Error('not found'), { statusCode: 404 })
    if (page.published_md == null) throw Object.assign(new Error('not published'), { statusCode: 409 })
    tenantId = page.tenant_id
    draftMd = decodeYdocContent(page.ydoc)
    const publishedMd = page.published_md

    // Equal skeletons mean only checkbox states differ. `task_draft_dirty` means unpublished prose
    // is in the way. `task_burst` means a faster click already folded this flip and the client
    // should resync.
    if (taskSkeleton(draftMd) !== taskSkeleton(publishedMd)) {
      throw Object.assign(new Error('draft has non-checkbox changes; publish them first'), { statusCode: 409, code: 'task_draft_dirty' })
    }
    // Fold every pending flip so that fast clicking works. The claimed index must be
    // among them, so a stale or fabricated index is refused.
    draftStates = taskStates(draftMd)
    const pubStates = taskStates(publishedMd)
    const diff = draftStates.reduce<number[]>((acc, st, i) => (st !== pubStates[i] ? [...acc, i] : acc), [])
    if (diff.length === 0 || !diff.includes(args.index)) {
      // Either another request already folded this flip (task_burst), or the flip never reached the
      // persisted draft because the collab socket was down (task_not_stored, and the client must
      // revert the box). `to` tells them apart. Without it, task_burst is returned.
      const publishedHere = pubStates[args.index]
      if (args.to !== undefined && publishedHere !== undefined && publishedHere !== args.to) {
        throw Object.assign(new Error('the flip never reached the draft; nothing was published'), { statusCode: 409, code: 'task_not_stored' })
      }
      throw Object.assign(new Error('the claimed checkbox is not flipped in the draft'), { statusCode: 409, code: 'task_burst' })
    }

    const tp = countTodoTasks(draftMd)
    const [p] = await tx<[{ published_at: Date }]>`
      UPDATE pages SET published_md = ${draftMd}, has_unpublished_changes = false,
        task_done = ${tp.done}, task_total = ${tp.total}, icon = ${extractFrontmatterIcon(draftMd)}
      WHERE id = ${args.pageId}
      RETURNING published_at
    `
    publishedAt = p.published_at
    outboxId = await enqueueOutbox(tx, { tenantId: page.tenant_id, pageId: args.pageId, operation: 'upsert' })
    // One checkbox_events row per folded flip, in the same tx so the log matches the published
    // state. `actor` is createdBy (`user:`/`guest:`), the same value revisions store.
    for (const index of diff) {
      await tx`
        INSERT INTO checkbox_events (tenant_id, page_id, actor, checkbox_index, checked)
        VALUES (${page.tenant_id}, ${args.pageId}, ${args.createdBy}, ${index}, ${draftStates[index]!})
      `
    }
  })
  processOutboxAsync(driver, outboxId, { tenantId, pageId: args.pageId, operation: 'upsert' })
  return { publishedAt }
}

// Write `page#space` and the published markers, each only if absent (OpenFGA rejects duplicate
// writes). They are written together so a page never has one without the other. Returns whether
// anything was written.
async function ensurePageSpaceLink(fga: OpenFgaClient, pageId: string, spaceId: string): Promise<boolean> {
  const tuples = await readObjectTuples(fga, `page:${pageId}`) // paginated, or a truncated read would re-write an existing tuple
  const has = (relation: string, user: string) => tuples.some((t: { relation: string; user: string }) => t.relation === relation && t.user === user)
  const writes = [
    ...(has('space', `space:${spaceId}`) ? [] : [{ user: `space:${spaceId}`, relation: 'space', object: `page:${pageId}` }]),
    ...PUBLISHED_MARKERS(pageId).filter((m) => !has(m.relation, m.user)),
  ]
  if (writes.length === 0) return false
  await writeTuples(fga, writes)
  return true
}

// Read the published content (view-gated). hasUnpublishedChanges compares the shared draft with
// the published snapshot.
export async function getPublished(
  db: TenantDb,
  fga: OpenFgaClient,
  // Guests pass a context so an expired share link is denied.
  args: { pageId: string; subject: string; context?: { current_time: string } },
): Promise<{ title: string; isHome: boolean; publishedMd: string | null; publishedAt: Date | null; hasUnpublishedChanges: boolean; canComment: boolean }> {
  const canView = await check(fga, args.subject, 'view', { type: 'page', id: args.pageId }, args.context)
  if (!canView) throw Object.assign(new Error('not found'), { statusCode: 404 })
  // Only what the guest view shows. isHome is a boolean because a home page's title already is the
  // space name, and sending the name separately would reveal the space behind a single-page link.
  const [row] = await db.sql<[{ title: string; is_home: boolean; published_md: string | null; published_at: Date | null; ydoc: Buffer | null; published_query_snapshot: string | null }]>`
    SELECT p.title, p.published_md, p.published_at, p.ydoc, p.published_query_snapshot,
           EXISTS (SELECT 1 FROM spaces s WHERE s.home_page_id = p.id) AS is_home
    FROM pages p WHERE p.id = ${args.pageId}
  `
  if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })
  const hasUnpublishedChanges = decodeYdocContent(row.ydoc) !== (row.published_md ?? '')
  // Guests get the baked anonymous list snapshot, as the public site does. Members keep the literal
  // `:::tagged`/`:::children` and the editor resolves it live through /list.
  const isGuest = args.subject.startsWith('share_link:')
  const publishedMd = isGuest && row.published_md != null
    ? substituteListSnapshots(
        row.published_md,
        await confirmListSnapshotForAnon(db.sql, fga, row.published_query_snapshot ? (JSON.parse(row.published_query_snapshot) as ListSnapshot) : null),
      )
    : row.published_md
  // Shows the comment composer. The comment routes re-check FGA.
  const canComment = await check(fga, args.subject, 'comment', { type: 'page', id: args.pageId }, args.context)
  return { title: row.title, isHome: row.is_home, publishedMd, publishedAt: row.published_at, hasUnpublishedChanges, canComment }
}

// The draft body, for a caller who may edit it. A viewer gets the same 404 as a stranger: a draft is
// as private here as it is in the app. The live draft is flushed first (best effort, bounded), as for a publish.
export async function getDraft(
  deps: { db: TenantDb; fga: OpenFgaClient; valkey: IORedis },
  args: { tenantId: string; pageId: string; subject: string },
): Promise<{ title: string; draftMd: string }> {
  if (!(await check(deps.fga, args.subject, 'edit', { type: 'page', id: args.pageId }))) {
    throw Object.assign(new Error('not found'), { statusCode: 404 })
  }
  await flushDraft(deps.valkey, docName(args.tenantId, args.pageId))
  const [row] = await deps.db.sql<[{ title: string; ydoc: Buffer | null }?]>`SELECT title, ydoc FROM pages WHERE id = ${args.pageId}`
  if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })
  return { title: row.title, draftMd: decodeYdocContent(row.ydoc) }
}

// ── per-page access grant/revoke/list ────────────────────────────
// Backs the permission UI and draft invitations. Only a `manage` holder may grant, revoke or list.
// A grantee is a member (user:<sub>) or a group (group:<id>#member). Share links and wildcards are
// not grantable here. `moderate` is the only way to appoint a moderator onto a private page.
export type PageRelation = 'view' | 'comment' | 'edit' | 'manage' | 'moderate' | 'delete' | 'share' | 'settings' | 'publish'
const PAGE_RELATIONS: PageRelation[] = ['view', 'comment', 'edit', 'manage', 'moderate', 'delete', 'share', 'settings', 'publish']

// Capability to the FGA relation to write. Direct grants go to `*_direct` leaves so they cascade
// down the parent chain. The base relations are computed and reject direct writes. `moderate` is
// written directly and does not cascade.
export function fgaRelationForCap(cap: PageRelation): 'view_direct' | 'comment_direct' | 'edit_direct' | 'manage_direct' | 'moderate' | 'delete_direct' | 'share_direct' | 'settings_direct' | 'publish_direct' {
  if (cap === 'view') return 'view_direct'
  if (cap === 'edit') return 'edit_direct'
  if (cap === 'manage') return 'manage_direct'
  if (cap === 'moderate') return 'moderate'
  if (cap === 'delete') return 'delete_direct'
  if (cap === 'share') return 'share_direct'
  if (cap === 'settings') return 'settings_direct'
  if (cap === 'publish') return 'publish_direct'
  return 'comment_direct'
}
// Stored FGA relation to capability, or null for relations that are not grants.
function capForFgaRelation(rel: string): PageRelation | null {
  if (rel === 'view_direct') return 'view'
  if (rel === 'edit_direct') return 'edit'
  if (rel === 'manage_direct') return 'manage'
  if (rel === 'comment_direct') return 'comment'
  if (rel === 'moderate') return 'moderate'
  if (rel === 'delete_direct') return 'delete'
  if (rel === 'share_direct') return 'share'
  if (rel === 'settings_direct') return 'settings'
  if (rel === 'publish_direct') return 'publish'
  return null
}

function validateGrant(grantee: string, relation: string): asserts relation is PageRelation {
  if (!PAGE_RELATIONS.includes(relation as PageRelation)) {
    throw Object.assign(new Error('relation must be one of view, comment, edit, manage, moderate, delete, share, settings, publish'), { statusCode: 400 })
  }
  if (!/^user:[^*\s]+$/.test(grantee) && !/^group:[^\s]+#member$/.test(grantee)) {
    throw Object.assign(new Error('grantee must be user:<sub> or group:<id>#member'), { statusCode: 400 })
  }
}

// Granting is gated on `share`, so without a ceiling a share holder could grant themselves manage.
// Share holders may grant view/comment/edit. Admin-class relations, including share itself, need manage.
const ADMIN_CLASS_RELATIONS = new Set<PageRelation>(['manage', 'moderate', 'delete', 'share', 'settings', 'publish'])

async function requireGrantAuthority(fga: OpenFgaClient, userId: string, pageId: string, relation: PageRelation): Promise<void> {
  await requireVerb(fga, userId, pageId, 'share')
  if (ADMIN_CLASS_RELATIONS.has(relation)) {
    await requireManage(fga, userId, pageId)
  }
}

// The page's own comment_open wildcards. The effective audience is the union of this and the space's.
async function readPageCommentAudience(fga: OpenFgaClient, pageId: string): Promise<{ guests: boolean; members: boolean }> {
  // comment_open accepts only the two wildcards directly (model.fga), at most two tuples.
  const { tuples } = await fga.read({ object: `page:${pageId}`, relation: 'comment_open' })
  let guests = false, members = false
  for (const t of tuples ?? []) {
    const key = t.key
    if (key?.relation !== 'comment_open') continue
    if (key.user === 'share_link:*') guests = true
    else if (key.user === 'user:*') members = true
  }
  return { guests, members }
}

async function requireManage(fga: OpenFgaClient, userId: string, pageId: string): Promise<void> {
  const canManage = await check(fga, `user:${userId}`, 'manage', { type: 'page', id: pageId })
  if (!canManage) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
}

// Gate on the split verb so capability grants pass. manage passes too via the model's superset.
async function requireVerb(fga: OpenFgaClient, userId: string, pageId: string, verb: 'delete' | 'share' | 'settings' | 'publish'): Promise<void> {
  const ok = await check(fga, `user:${userId}`, verb, { type: 'page', id: pageId })
  if (!ok) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
}

// The model keeps admin verbs alive on trashed pages (delete authorizes restore and purge), so
// share/settings routes refuse trashed pages themselves. Call after the verb check, so only an
// authorized caller can tell trashed from live.
export async function requireNotTrashed(db: TenantDb, pageId: string): Promise<void> {
  const [row] = await db.sql<[{ deleted_root_id: string | null }?]>`SELECT deleted_root_id FROM pages WHERE id = ${pageId}`
  if (!row || row.deleted_root_id) throw Object.assign(new Error('not found'), { statusCode: 404 })
}

// Taking away what is not there succeeds without an audit row or an event, as on a space.
async function holdsTuple(fga: OpenFgaClient, tuple: { user: string; relation: string; object: string }): Promise<boolean> {
  const { tuples } = await fga.read(tuple) // fga-read-ok: a fully named tuple matches at most once.
  return (tuples ?? []).length > 0
}

// Moderation gate for freeze, per-actor revert and patrol: `moderate` or `manage` passes. Neither
// implies the other in the model, so both are checked.
export async function requireModerate(fga: OpenFgaClient, userId: string, pageId: string): Promise<void> {
  const target = { type: 'page' as const, id: pageId }
  const [canModerate, canManage] = await Promise.all([
    check(fga, `user:${userId}`, 'moderate', target),
    check(fga, `user:${userId}`, 'manage', target),
  ])
  if (!canModerate && !canManage) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
}

export async function grantPageAccess(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { pageId: string; tenantId: string; userId: string; grantee: string; relation: string; plan?: string },
): Promise<void> {
  validateGrant(args.grantee, args.relation)
  await requireGrantAuthority(fga, args.userId, args.pageId, args.relation as PageRelation)
  await requireNotTrashed(db, args.pageId)
  // Stored as a role assignment so it joins the reference count on shared leaves. Otherwise
  // revoking this or an overlapping custom role would remove the other's access too.
  const { assignRoleInTx } = await import('./roles.js')
  await assignRoleInTx(db, fga, driver, {
    tenant: { id: args.tenantId, plan: args.plan ?? '' },
    roleId: null,
    builtinCapability: args.relation,
    capabilities: [args.relation as never],
    resourceType: 'page',
    resourceId: args.pageId,
    principal: args.grantee,
    actorSub: args.userId,
    onDuplicate: 'ignore',
    auditAction: 'page.access_granted',
    skipAudit: args.plan === undefined,
  })
  emit({ type: 'page.access_granted', tenantId: args.tenantId, pageId: args.pageId, grantee: args.grantee, relation: args.relation, actorId: args.userId })
}

export async function revokePageAccess(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { pageId: string; tenantId: string; userId: string; grantee: string; relation: string; plan?: string },
): Promise<{ stillCovered: { capability: string; via?: string }[] }> {
  validateGrant(args.grantee, args.relation)
  await requireGrantAuthority(fga, args.userId, args.pageId, args.relation as PageRelation)
  await requireNotTrashed(db, args.pageId)
  // Revoke the assignment row when there is one. A legacy grant without a row falls back to a
  // direct tuple delete, guarded so it cannot remove a leaf another assignment still uses.
  const { unassignRoleInTx, redactCoverage } = await import('./roles.js')
  // Role names are manage-gated, and this route only needs share.
  const mayNameCoverage = await check(fga, `user:${args.userId}`, 'manage', { type: 'page', id: args.pageId })
  const [row] = await db.sql<{ id: string }[]>`
    SELECT id FROM role_assignments
    WHERE builtin_capability = ${args.relation} AND resource_type = 'page' AND resource_id = ${args.pageId} AND principal = ${args.grantee}`
  let stillCovered: { capability: string; via?: string }[] = []
  if (row) {
    const r = await unassignRoleInTx(db, fga, driver, {
      tenant: { id: args.tenantId, plan: args.plan ?? '' },
      assignmentId: row.id, actorSub: args.userId,
      auditAction: 'page.access_revoked', skipAudit: args.plan === undefined,
    })
    stillCovered = redactCoverage(r.stillCovered, mayNameCoverage)
  } else {
    const covering = await db.sql<{ via: string }[]>`
      SELECT COALESCE(r.name, a.builtin_capability) AS via FROM role_assignments a LEFT JOIN roles r ON r.id = a.role_id
      WHERE a.resource_type = 'page' AND a.resource_id = ${args.pageId} AND a.principal = ${args.grantee}
        AND ${args.relation} = ANY(COALESCE(r.capabilities, ARRAY[a.builtin_capability]))`
    // Nothing would change, so refuse. Carrying on would audit and announce a revoke that did not happen.
    if (covering.length > 0) {
      throw Object.assign(new Error('still granted by another assignment'), {
        statusCode: 409, code: 'still_covered', coveredBy: mayNameCoverage ? covering.map((c) => c.via) : [],
      })
    }
    const grant = { user: args.grantee, relation: fgaRelationForCap(args.relation as PageRelation), object: `page:${args.pageId}` }
    if (!(await holdsTuple(fga, grant))) return { stillCovered: [] }
    const oid = await db.tx(async (tx) => {
      if (args.plan !== undefined) {
        await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.userId}`, action: 'page.access_revoked', target: `page:${args.pageId}` })
      }
      const o = await enqueueOutbox(tx, { tenantId: args.tenantId, pageId: args.pageId, operation: 'upsert' })
      await deleteTuples(fga, [grant])
      return o
    })
    // Reindex so the grantee drops out of the search viewer set.
    processOutboxAsync(driver, oid, { tenantId: args.tenantId, pageId: args.pageId, operation: 'upsert' })
  }
  // Best-effort. Watchers who can still view through another path keep their watch.
  void sweepUnviewableWatches(db, fga, [args.pageId]).catch(() => {})
  // Only announce the event if access was actually lost, or a consumer mirroring permissions would
  // de-provision someone who still has it.
  if (!stillCovered.some((c) => c.capability === args.relation)) {
    emit({ type: 'page.access_revoked', tenantId: args.tenantId, pageId: args.pageId, grantee: args.grantee, relation: args.relation, actorId: args.userId })
  }
  return { stillCovered }
}

// Restrict a principal from a page: page#restricted subtracts from view and edit, so the page 404s
// for them even if they can view the space.
function validateRestrictee(who: string): void {
  // A specific share link may be restricted (to exclude a folder-link guest from one child page), while
  // wildcards may not.
  if (!/^user:[^*\s]+$/.test(who) && !/^group:[^\s]+#member$/.test(who) && !/^share_link:[^*\s]+$/.test(who)) {
    throw Object.assign(new Error('restrictee must be user:<sub>, group:<id>#member or share_link:<id>'), { statusCode: 400 })
  }
}

export async function restrictPageAccess(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { pageId: string; tenantId: string; userId: string; principal: string; plan?: string },
): Promise<void> {
  validateRestrictee(args.principal)
  await requireVerb(fga, args.userId, args.pageId, 'share')
  await requireNotTrashed(db, args.pageId)
  const oid = await db.tx(async (tx) => {
    if (args.plan !== undefined) {
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.userId}`, action: 'page.access_restricted', target: `page:${args.pageId}` })
    }
    const o = await enqueueOutbox(tx, { tenantId: args.tenantId, pageId: args.pageId, operation: 'upsert' })
    await writeTuples(fga, [{ user: args.principal, relation: 'restricted', object: `page:${args.pageId}` }])
    return o
  })
  processOutboxAsync(driver, oid, { tenantId: args.tenantId, pageId: args.pageId, operation: 'upsert' })
  void sweepUnviewableWatches(db, fga, [args.pageId]).catch(() => {})
  emit({ type: 'page.access_restricted', tenantId: args.tenantId, pageId: args.pageId, grantee: args.principal, relation: 'restricted', actorId: args.userId })
}

export async function unrestrictPageAccess(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { pageId: string; tenantId: string; userId: string; principal: string; plan?: string },
): Promise<void> {
  validateRestrictee(args.principal)
  await requireVerb(fga, args.userId, args.pageId, 'share')
  await requireNotTrashed(db, args.pageId)
  const restriction = { user: args.principal, relation: 'restricted', object: `page:${args.pageId}` }
  if (!(await holdsTuple(fga, restriction))) return
  const oid = await db.tx(async (tx) => {
    if (args.plan !== undefined) {
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.userId}`, action: 'page.access_unrestricted', target: `page:${args.pageId}` })
    }
    const o = await enqueueOutbox(tx, { tenantId: args.tenantId, pageId: args.pageId, operation: 'upsert' })
    await deleteTuples(fga, [restriction])
    return o
  })
  processOutboxAsync(driver, oid, { tenantId: args.tenantId, pageId: args.pageId, operation: 'upsert' })
  emit({ type: 'page.access_unrestricted', tenantId: args.tenantId, pageId: args.pageId, grantee: args.principal, relation: 'restricted', actorId: args.userId })
}

/** How many of a page's tuples one restriction read may take. */
export const RESTRICTIONS_PAGE_SIZE = 100

export interface PageRestrictionsPage {
  restrictions: { principal: string; displayName?: string | null }[]
  nextCursor: string | null
}

export async function listPageRestrictions(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageId: string; userId: string; cursor?: string; pageSize?: number },
): Promise<PageRestrictionsPage> {
  await requireVerb(fga, args.userId, args.pageId, 'share')
  await requireNotTrashed(db, args.pageId)
  // Paged by FGA continuation token. The relation filter runs after the read, so a page of results
  // can hold no restrictions while more follow. Callers must keep walking until `nextCursor` is absent.
  const { tuples, nextCursor } = await readObjectTuplesPage(fga, `page:${args.pageId}`, {
    pageSize: args.pageSize ?? RESTRICTIONS_PAGE_SIZE,
    ...(args.cursor ? { cursor: args.cursor } : {}),
  })
  const out: { principal: string; displayName?: string | null }[] = []
  for (const key of tuples) {
    if (key.relation === 'restricted' && key.user) out.push({ principal: key.user })
  }
  // Display names, as on the grant list, resolved on the caller's RLS handle.
  const userSubs = out.filter((r) => r.principal.startsWith('user:')).map((r) => r.principal.slice('user:'.length))
  if (userSubs.length > 0) {
    const ids = await resolveAuthorIdentities(db, userSubs)
    for (const r of out) {
      if (r.principal.startsWith('user:')) r.displayName = ids.get(r.principal.slice('user:'.length))?.displayName ?? null
    }
  }
  return { restrictions: out, nextCursor }
}

/** Every restriction on a page, by walking. The dialog is where one is lifted, so it needs them all. */
export async function listAllPageRestrictions(
  db: TenantDb,
  fga: OpenFgaClient,
  // `pageSize` is for tests, to produce result pages the relation filter empties.
  args: { pageId: string; userId: string; pageSize?: number },
): Promise<{ principal: string; displayName?: string | null }[]> {
  const out: { principal: string; displayName?: string | null }[] = []
  let cursor: string | undefined
  do {
    const page: PageRestrictionsPage = await listPageRestrictions(db, fga, { ...args, ...(cursor ? { cursor } : {}) })
    out.push(...page.restrictions)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return out
}

// Folder-inherited grants require `published`, so a draft stays creator-only until its first
// publish. A pair for the same reason as PRIVATE_MARKERS.
const PUBLISHED_MARKERS = (pageId: string) => [
  { user: 'user:*', relation: 'published', object: `page:${pageId}` },
  { user: 'share_link:*', relation: 'published', object: `page:${pageId}` },
]

// Not manage-gated: anyone who can view a private page is on its allowlist, so the lock badge leaks
// nothing. isPagePrivate is the manage-gated read for the permission UI.
async function readPagePrivate(fga: OpenFgaClient, pageId: string): Promise<boolean> {
  // a marker relation. The model's only writers are the wildcard pair (user:* / share_link:*), so at most two tuples exist.
  const { tuples } = await fga.read({ object: `page:${pageId}`, relation: 'private' })
  return (tuples ?? []).some(({ key }) => key?.relation === 'private' && key.user === 'user:*')
}

export async function setPagePrivate(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { pageId: string; tenantId: string; userId: string; plan?: string },
): Promise<void> {
  await requireVerb(fga, args.userId, args.pageId, 'share')
  await requireNotTrashed(db, args.pageId)
  // The marker goes on the root and cascades, but descendants' own public grants and share links are
  // not subtracted by the model, so those are removed across the whole subtree.
  const subtree = [args.pageId, ...(await descendantIds(db.sql, args.pageId))]
  // Once the marker exists the webhook drain suppresses events for these pages, so record now whether
  // each was deliverable. Otherwise `page.made_private` and `share_link.revoked` would never be sent.
  const wasDeliverable = new Map<string, boolean>()
  for (const id of subtree) wasDeliverable.set(id, (await pageEventDisposition(fga, { pageId: id })) === 'deliver')
  const oids = await db.tx(async (tx) => {
    if (args.plan !== undefined) {
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.userId}`, action: 'page.made_private', target: `page:${args.pageId}` })
    }
    const os: string[] = []
    for (const id of subtree) os.push(await enqueueOutbox(tx, { tenantId: args.tenantId, pageId: id, operation: 'upsert' }))
    await writePrivateMarkers(fga, args.pageId)
    return os
  })
  // Strip each page's public grant one by one (a batch would fail if any page was not public). The
  // model does not subtract private from the public grant, so a failed strip leaves the page
  // world-readable: collect failures and raise them after the rest of the sweep.
  const stillPublic: string[] = []
  for (const id of subtree) {
    await deleteTuples(fga, [PUBLIC_GRANT(id)]).catch((e) => { if (!isAlreadyConverged(e)) stillPublic.push(id) })
  }
  // After the marker and strip, so a revoke failure cannot undo them.
  const revoked: { id: string; pageId: string }[] = []
  const failed: string[] = []
  for (const id of subtree) {
    const r = await revokeResourceShareLinks(db, fga, { type: 'page', id }, args.tenantId, args.userId)
    revoked.push(...r.revoked); if (r.failed.length) failed.push(...r.failed)
  }
  // Reindex so is_public flips and space members drop from the viewer set.
  subtree.forEach((id, i) => processOutboxAsync(driver, oids[i]!, { tenantId: args.tenantId, pageId: id, operation: 'upsert' }))
  void sweepUnviewableWatches(db, fga, [args.pageId]).catch(() => {})
  invalidatePageBadge(args.tenantId, args.pageId)
  // Before the raise below: these links are revoked even if the strip failed.
  for (const link of revoked) emit({ type: 'share_link.revoked', tenantId: args.tenantId, shareLinkId: link.id, pageId: link.pageId, actorId: args.userId, pageWasDeliverable: wasDeliverable.get(link.pageId) ?? false })
  // A page whose public grant survived is still world-readable, so do not report success. Retrying
  // re-attempts the strip. The audit row already records the marker, which was written.
  if (stillPublic.length) {
    console.error('[setPagePrivate] public grant survived — these pages are still anonymously readable', { pageId: args.pageId, stillPublic })
    throw Object.assign(new Error('the page is marked private, but its public grant could not be removed'), {
      statusCode: 500, code: 'public_grant_not_removed', pages: stillPublic,
    })
  }
  emit({ type: 'page.made_private', tenantId: args.tenantId, pageId: args.pageId, actorId: args.userId, pageWasDeliverable: wasDeliverable.get(args.pageId) ?? false })
  // The page is private, but these links stay live in FGA until a retry (revoked_at stays NULL).
  if (failed.length) console.error('[setPagePrivate] subtree share-link revoke incomplete (private applied; links pending FGA delete)', { pageId: args.pageId, failed: failed.map(maskLinkId) })
}

export async function unsetPagePrivate(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { pageId: string; tenantId: string; userId: string; plan?: string },
): Promise<void> {
  await requireVerb(fga, args.userId, args.pageId, 'share')
  await requireNotTrashed(db, args.pageId)
  // Space inheritance resumes for the whole subtree, so reindex all of it. Public grants and share
  // links removed by setPagePrivate are not restored.
  const subtree = [args.pageId, ...(await descendantIds(db.sql, args.pageId))]
  const oids = await db.tx(async (tx) => {
    if (args.plan !== undefined) {
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.userId}`, action: 'page.made_non_private', target: `page:${args.pageId}` })
    }
    const os: string[] = []
    for (const id of subtree) os.push(await enqueueOutbox(tx, { tenantId: args.tenantId, pageId: id, operation: 'upsert' }))
    // A failure rolls back the audit row and outbox entries. A legacy page has only user:*.
    await removeGrants(fga, PRIVATE_MARKERS(args.pageId))
    return os
  })
  subtree.forEach((id, i) => processOutboxAsync(driver, oids[i]!, { tenantId: args.tenantId, pageId: id, operation: 'upsert' }))
  await rebakeListSnapshots(db, fga, { pageIds: subtree })
  invalidatePageBadge(args.tenantId, args.pageId)
  emit({ type: 'page.made_non_private', tenantId: args.tenantId, pageId: args.pageId, actorId: args.userId })
}

// Page freeze. The model subtracts the markers from edit below manage, so every edit path that
// blocked with no per-path code. View is unaffected, so no reindex. A page holds at
// most one level. `frozen` is a pair like the private marker, and `frozen_guests` blocks only links.
export type PageFreezeLevel = 'full' | 'guests'
const FROZEN_MARKERS = (pageId: string) => [
  { user: 'user:*', relation: 'frozen', object: `page:${pageId}` },
  { user: 'share_link:*', relation: 'frozen', object: `page:${pageId}` },
]
const FROZEN_GUESTS_MARKERS = (pageId: string) => [
  { user: 'share_link:*', relation: 'frozen_guests', object: `page:${pageId}` },
]

// Not manage-gated, like readPagePrivate.
async function readPageFrozen(fga: OpenFgaClient, pageId: string): Promise<PageFreezeLevel | null> {
  const [full, guests] = await Promise.all([
    // a marker relation. The model's only writers are the wildcard pair (user:* / share_link:*), so at most two tuples exist.
    fga.read({ object: `page:${pageId}`, relation: 'frozen' }),
    // a marker relation. The model's only writers are the wildcard pair (user:* / share_link:*), so at most two tuples exist.
    fga.read({ object: `page:${pageId}`, relation: 'frozen_guests' }),
  ])
  if ((full.tuples ?? []).some(({ key }) => key?.relation === 'frozen' && key.user === 'user:*')) return 'full'
  if ((guests.tuples ?? []).some(({ key }) => key?.relation === 'frozen_guests' && key.user === 'share_link:*')) return 'guests'
  return null
}

export async function setPageFrozen(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageId: string; tenantId: string; userId: string; level: PageFreezeLevel; plan?: string },
): Promise<void> {
  await requireModerate(fga, args.userId, args.pageId)
  await requireNotTrashed(db, args.pageId)
  const current = await readPageFrozen(fga, args.pageId)
  if (current === args.level) return
  await db.tx(async (tx) => {
    if (args.plan !== undefined) {
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.userId}`, action: 'page.frozen', target: `page:${args.pageId}` })
    }
    // Write the new level before clearing the other: if a delete fails, the request fails with the page
    // at least as locked as asked. The write tolerates markers an earlier failed attempt left.
    await addGrants(fga, args.level === 'full' ? FROZEN_MARKERS(args.pageId) : FROZEN_GUESTS_MARKERS(args.pageId))
    const other = args.level === 'full' ? FROZEN_GUESTS_MARKERS(args.pageId) : FROZEN_MARKERS(args.pageId)
    await removeGrants(fga, other)
  })
  invalidatePageBadge(args.tenantId, args.pageId)
  emit({ type: 'page.frozen', tenantId: args.tenantId, pageId: args.pageId, level: args.level, actorId: args.userId })
}

export async function unsetPageFrozen(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageId: string; tenantId: string; userId: string; plan?: string },
): Promise<void> {
  await requireModerate(fga, args.userId, args.pageId)
  await requireNotTrashed(db, args.pageId)
  await db.tx(async (tx) => {
    if (args.plan !== undefined) {
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.userId}`, action: 'page.unfrozen', target: `page:${args.pageId}` })
    }
    await removeGrants(fga, [...FROZEN_MARKERS(args.pageId), ...FROZEN_GUESTS_MARKERS(args.pageId)])
  })
  invalidatePageBadge(args.tenantId, args.pageId)
  emit({ type: 'page.unfrozen', tenantId: args.tenantId, pageId: args.pageId, actorId: args.userId })
}

// Make a published page anonymously public via `view_base@user:*`. The tenant-wide switch is
// enforced at read time in the public routes. Drafts and private pages are refused.
export async function setPagePublic(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { pageId: string; tenantId: string; userId: string; plan?: string },
): Promise<void> {
  await requireVerb(fga, args.userId, args.pageId, 'share')
  await requireNotTrashed(db, args.pageId)
  const [p] = await db.sql<{ published_at: Date | null }[]>`SELECT published_at FROM pages WHERE id = ${args.pageId}`
  if (!p || p.published_at == null) throw Object.assign(new Error('only a published page can be made public'), { statusCode: 400 })
  // Private by its own marker or a folder's. Checked as late as possible. The re-check after the write
  // closes the remaining race.
  if (await isEffectivelyPrivate(fga, args.pageId)) throw Object.assign(new Error('a private page cannot be made public'), { statusCode: 409 })
  const oid = await db.tx(async (tx) => {
    if (args.plan !== undefined) {
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.userId}`, action: 'page.made_public', target: `page:${args.pageId}` })
    }
    // Crawler indexing is opt-in.
    await tx`UPDATE pages SET noindex = true WHERE id = ${args.pageId}`
    const o = await enqueueOutbox(tx, { tenantId: args.tenantId, pageId: args.pageId, operation: 'upsert' })
    const [sp] = await tx<[{ space_id: string }?]>`SELECT space_id FROM pages WHERE id = ${args.pageId}`
    await fanOutFeedEvent(tx, { tenantId: args.tenantId, eventType: 'page.made_public', pageId: args.pageId, spaceId: sp?.space_id ?? null, actor: `user:${args.userId}`, publishedAt: p.published_at })
    await writeTuples(fga, [PUBLIC_GRANT(args.pageId)]) // view_base@user:*, so is_public flips true on reindex
    return o
  })
  // The page or a folder above it may have become private between the check and the write. Re-read,
  // and if so remove the grant so private always wins.
  if (await isEffectivelyPrivate(fga, args.pageId)) {
    // A failed delete leaves the private page world-readable, so it propagates instead of the 409.
    await removeGrants(fga, [PUBLIC_GRANT(args.pageId)])
    throw Object.assign(new Error('a private page cannot be made public'), { statusCode: 409 })
  }
  processOutboxAsync(driver, oid, { tenantId: args.tenantId, pageId: args.pageId, operation: 'upsert' })
  await rebakeListSnapshots(db, fga, { pageIds: [args.pageId] })
  emit({ type: 'page.made_public', tenantId: args.tenantId, pageId: args.pageId, actorId: args.userId })
}

export async function unsetPagePublic(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { pageId: string; tenantId: string; userId: string; plan?: string },
): Promise<void> {
  await requireVerb(fga, args.userId, args.pageId, 'share')
  await requireNotTrashed(db, args.pageId)
  const oid = await db.tx(async (tx) => {
    if (args.plan !== undefined) {
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.userId}`, action: 'page.made_non_public', target: `page:${args.pageId}` })
    }
    const o = await enqueueOutbox(tx, { tenantId: args.tenantId, pageId: args.pageId, operation: 'upsert' })
    const [pg] = await tx<[{ published_at: Date | null; space_id: string }?]>`SELECT published_at, space_id FROM pages WHERE id = ${args.pageId}`
    await fanOutFeedEvent(tx, { tenantId: args.tenantId, eventType: 'page.made_non_public', pageId: args.pageId, spaceId: pg?.space_id ?? null, actor: `user:${args.userId}`, publishedAt: pg?.published_at ?? null })
    // Only "already absent" is ignored. Any other failure leaves the page public, so it propagates
    // and rolls back the audit row and outbox entry.
    await removeGrants(fga, [PUBLIC_GRANT(args.pageId)])
    return o
  })
  processOutboxAsync(driver, oid, { tenantId: args.tenantId, pageId: args.pageId, operation: 'upsert' })
  emit({ type: 'page.made_non_public', tenantId: args.tenantId, pageId: args.pageId, actorId: args.userId })
}

// The tenant-wide public switch, read fresh on every anonymous public request. Off makes the whole
// public site 404 without touching grants or the index, so turning it back on restores it.
export async function publicSurfaceEnabled(db: TenantDb): Promise<boolean> {
  const [row] = await db.sql<{ public_enabled: boolean }[]>`SELECT public_enabled FROM tenant_settings LIMIT 1` // RLS-scoped to this tenant (like ai_enabled)
  return row?.public_enabled === true
}

export async function setTenantPublicEnabled(db: TenantDb, tenantId: string, enabled: boolean): Promise<void> {
  await db.sql`
    INSERT INTO tenant_settings (tenant_id, public_enabled)
    VALUES (${tenantId}, ${enabled})
    ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = ${enabled}, updated_at = now()
  `
}

// Whether visitors may copy this workspace's web-published pages (on unless turned off).
export async function publicCopyAllowed(db: TenantDb): Promise<boolean> {
  const [row] = await db.sql<{ public_copy_enabled: boolean }[]>`SELECT public_copy_enabled FROM tenant_settings LIMIT 1` // RLS-scoped
  return row?.public_copy_enabled !== false
}

export async function setTenantPublicCopyAllowed(db: TenantDb, tenantId: string, allowed: boolean): Promise<void> {
  await db.sql`
    INSERT INTO tenant_settings (tenant_id, public_copy_enabled)
    VALUES (${tenantId}, ${allowed})
    ON CONFLICT (tenant_id) DO UPDATE SET public_copy_enabled = ${allowed}, updated_at = now()
  `
}

// Share-gated read of a page's public state for the toggle UI.
export async function isPagePublic(db: TenantDb, fga: OpenFgaClient, args: { pageId: string; userId: string }): Promise<boolean> {
  await requireVerb(fga, args.userId, args.pageId, 'share')
  await requireNotTrashed(db, args.pageId)
  return hasPublicGrant(fga, args.pageId)
}

// Is the page private (allowlist mode)? Manage-gated read for the permissions UI.
export async function isPagePrivate(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageId: string; userId: string },
): Promise<{ private: boolean; privateInherited: boolean }> {
  await requireVerb(fga, args.userId, args.pageId, 'share')
  await requireNotTrashed(db, args.pageId)
  const [row] = await db.sql<[{ parent_id: string | null }?]>`SELECT parent_id FROM pages WHERE id = ${args.pageId}`
  return privacyOf(fga, args.pageId, row?.parent_id ?? null)
}

// `private` is the page's own marker, the one its toggle writes. `privateInherited` says a folder above
// makes it private too. It does not say which folder, because the reader may not be able to see it.
async function privacyOf(fga: OpenFgaClient, pageId: string, parentId: string | null): Promise<{ private: boolean; privateInherited: boolean }> {
  const own = await readPagePrivate(fga, pageId)
  if (own) return { private: true, privateInherited: parentId !== null && await isEffectivelyPrivate(fga, parentId) }
  return { private: false, privateInherited: await isEffectivelyPrivate(fga, pageId) }
}

/** How many of a page's tuples one access read may take. */
export const PAGE_ACCESS_PAGE_SIZE = 100

export interface PageAccessPage {
  grants: { grantee: string; relation: PageRelation; groupName?: string; displayName?: string | null }[]
  nextCursor: string | null
}

export async function listPageAccess(
  fga: OpenFgaClient,
  db: TenantDb,
  args: { pageId: string; tenantId: string; userId: string; cursor?: string; pageSize?: number },
): Promise<PageAccessPage> {
  await requireVerb(fga, args.userId, args.pageId, 'share')
  await requireNotTrashed(db, args.pageId)
  // Paged by FGA continuation token. Filters run after the read, so a page of results can hold no
  // grants while more follow. Callers walk on `nextCursor` (see listAllPageAccess).
  const { tuples, nextCursor } = await readObjectTuplesPage(fga, `page:${args.pageId}`, {
    pageSize: args.pageSize ?? PAGE_ACCESS_PAGE_SIZE,
    ...(args.cursor ? { cursor: args.cursor } : {}),
  })
  // groupFgaId is one-way, so map group grantees back to names.
  const byId = groupNameByFgaId(args.tenantId, await listAllGroupNames(db))
  // Hide tuples that only exist as a custom role's expansion, so one role does not show as several
  // capability rows. Keep them when a built-in grant also owns them, or it could not be revoked.
  // `manage` is never hidden: it may be the creator's leaf, which no row represents.
  const customOwned = new Set<string>()
  const builtinOwned = new Set<string>()
  for (const r of await db.sql<{ principal: string; caps: string[] | null; builtin_capability: string | null }[]>`
    SELECT a.principal, COALESCE(r.capabilities, ARRAY[a.builtin_capability]) AS caps, a.builtin_capability
    FROM role_assignments a LEFT JOIN roles r ON r.id = a.role_id
    WHERE a.resource_type = 'page' AND a.resource_id = ${args.pageId}`) {
    for (const c of r.caps ?? []) (r.builtin_capability != null ? builtinOwned : customOwned).add(`${r.principal} ${c}`)
  }
  const out: { grantee: string; relation: PageRelation; groupName?: string; displayName?: string | null }[] = []
  for (const key of tuples) {
    const cap = capForFgaRelation(key.relation)
    if (!cap) continue
    // Member and group grants only, never share links.
    if (!/^user:[^*\s]+$/.test(key.user) && !/^group:[^\s]+#member$/.test(key.user)) continue
    if (cap !== 'manage' && customOwned.has(`${key.user} ${cap}`) && !builtinOwned.has(`${key.user} ${cap}`)) continue
    const groupName = resolveGroupName(key.user, byId)
    out.push({ grantee: key.user, relation: cap, ...(groupName ? { groupName } : {}) })
  }
  // Display names for principals the caller can already see, resolved on the caller's RLS handle so
  // a cross-tenant sub comes back unknown.
  const userSubs = out.filter((g) => g.grantee.startsWith('user:') && !g.groupName).map((g) => g.grantee.slice('user:'.length))
  if (userSubs.length > 0) {
    const ids = await resolveAuthorIdentities(db, userSubs)
    for (const g of out) {
      if (g.grantee.startsWith('user:') && !g.groupName) g.displayName = ids.get(g.grantee.slice('user:'.length))?.displayName ?? null
    }
  }
  return { grants: out, nextCursor }
}

/**
 * Every grant on a page. The permissions dialog needs the full list, or some grants could not be
 * revoked. `pageSize` is for tests.
 */
export async function listAllPageAccess(
  fga: OpenFgaClient,
  db: TenantDb,
  args: { pageId: string; tenantId: string; userId: string; pageSize?: number },
): Promise<PageAccessPage['grants']> {
  const out: PageAccessPage['grants'] = []
  let cursor: string | undefined
  do {
    const page: PageAccessPage = await listPageAccess(fga, db, { ...args, ...(cursor ? { cursor } : {}) })
    out.push(...page.grants)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return out
}

// Pages overview for a space manager: per page, publish state, direct member/group grant count and
// active share link count.
export interface PageOverview {
  id: string; title: string; published: boolean; hasUnpublishedChanges: boolean; grantCount: number; linkCount: number
}
// Paged because each row costs an FGA read. Keyset paging, since pages move under an OFFSET. The id
// breaks ties because `position` is not unique. Search runs server-side so it covers unfetched pages.
export const PAGES_OVERVIEW_LIMIT = 50

export interface PageOverviewPage { items: PageOverview[]; nextCursor: string | null }

/** `position|id`, opaque to the client, which only hands it back. */
const encodeCursor = (position: number, id: string): string => `${position}|${id}`
const decodeCursor = (c: string | undefined): { position: number; id: string } | null => {
  const at = c?.lastIndexOf('|') ?? -1
  if (at == null || at <= 0) return null
  const position = Number(c!.slice(0, at))
  return Number.isFinite(position) ? { position, id: c!.slice(at + 1) } : null
}

/** How many children one branch response may carry. */
export const BRANCH_PAGE_LIMIT = 100

export interface BranchPage { pages: Page[]; nextCursor: string | null }

/**
 * One branch of the page tree: the children of one parent, ordered `position, created_at`. Paging
 * per branch keeps cursors stable as nodes open and close. An unusable cursor restarts the branch
 * and sets `restarted`.
 *
 * A missing, foreign, other-space or invisible parent all return the same 404, so the route cannot
 * be used to probe page ids. Parent visibility implies nothing about children, so every row is
 * checked on its own.
 */
// Space edit links sit on `space#editor` only (keeping them off `viewer_member`, which gates
// templates), but edit-link guests may browse the tree, so both relations are accepted here.
async function canOpenSpaceRoot(
  fga: OpenFgaClient, subject: string, spaceId: string, context?: { current_time: string },
): Promise<boolean> {
  if (await checkRelation(fga, subject, 'viewer', { type: 'space', id: spaceId }, context)) return true
  return checkRelation(fga, subject, 'editor', { type: 'space', id: spaceId }, context)
}

export async function listBranch(
  db: TenantDb,
  fga: OpenFgaClient,
  args: {
    spaceId: string
    parentId: string | null
    subject: string
    context?: { current_time: string }
    limit?: number
    cursor?: string
    // A callback keeps these ids out of the return value, which is sent to the client as-is. The
    // invisible ids must never be serialized.
    onInvisible?: (ids: string[]) => void
  },
): Promise<BranchPage & { restarted: boolean }> {
  const notFound = () => Object.assign(new Error('not found'), { statusCode: 404 })
  const limit = Math.min(500, Math.max(1, args.limit ?? BRANCH_PAGE_LIMIT))

  if (args.parentId === null) {
    if (!(await canOpenSpaceRoot(fga, args.subject, args.spaceId, args.context))) {
      throw notFound()
    }
  } else {
    const [row] = await db.sql<[{ space_id: string; deleted_at: Date | null }?]>`
      SELECT space_id, deleted_at FROM pages WHERE id = ${args.parentId}`
    if (!row || row.deleted_at || row.space_id !== args.spaceId) throw notFound()
    if (!(await checkRelation(fga, args.subject, 'view', { type: 'page', id: args.parentId }, args.context))) {
      throw notFound()
    }
  }

  // A cursor that fails to decode restarts the branch, and the caller must then replace its rows.
  let anchor: { position: number; at: string } | null = null
  let restarted = false
  if (args.cursor) {
    const decoded = decodePositionCursor(args.cursor)
    if (decoded) anchor = decoded
    else restarted = true
  }

  // The home-page exclusion applies to every level, the root included. `created_epoch` keeps
  // full precision for the cursor.
  const rows = await db.sql<PageRow[]>`
    SELECT p.id, p.tenant_id, p.space_id, p.parent_id, p.title, p.position, p.created_at, p.updated_at,
           extract(epoch from p.created_at)::text AS created_epoch,
           p.has_unpublished_changes, (p.published_at IS NOT NULL) AS published, p.task_done, p.task_total, p.icon
    FROM pages p JOIN spaces s ON s.id = p.space_id
    WHERE p.space_id = ${args.spaceId} AND p.deleted_at IS NULL
      AND (s.home_page_id IS NULL OR p.id != s.home_page_id)
      AND ${args.parentId === null ? db.sql`p.parent_id IS NULL` : db.sql`p.parent_id = ${args.parentId}`}
      ${anchor ? db.sql`AND (p.position, p.created_at) > (${anchor.position}, to_timestamp(${anchor.at}::numeric))` : db.sql``}
    ORDER BY p.position, p.created_at
    LIMIT ${limit + 1}
  `
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  // From the last SQL row, because a window may contain no visible rows at all.
  const lastRow = page[page.length - 1]
  const nextCursor = hasMore && lastRow ? encodePositionCursor(lastRow.position, lastRow.created_epoch!) : null

  // A row gets a chevron only if it has a child this user can see, checked in the same batch. The
  // probe is capped per row, so a visible child behind many invisible siblings may get no chevron.
  const kids = page.length
    ? await db.sql<{ id: string; parent_id: string }[]>`
        SELECT id, parent_id FROM (
          SELECT p.id, p.parent_id,
                 ROW_NUMBER() OVER (PARTITION BY p.parent_id ORDER BY p.position, p.created_at) AS rn
          FROM pages p JOIN spaces s ON s.id = p.space_id
          WHERE p.parent_id = ANY(${page.map((r) => r.id)}) AND p.space_id = ${args.spaceId}
            AND p.deleted_at IS NULL AND (s.home_page_id IS NULL OR p.id != s.home_page_id)
        ) x WHERE rn <= ${CHEVRON_PROBE_CAP}`
    : []

  const checked = new Set(await filterAuthorized(
    fga, args.subject, 'view', [...page.map((r) => r.id), ...kids.map((k) => k.id)], args.context))
  const visible = new Set(page.map((r) => r.id).filter((id) => checked.has(id)))
  const expandable = new Set(kids.filter((k) => checked.has(k.id)).map((k) => k.parent_id))

  // Placeholders are served separately by `/pages/tree-placeholders` so they do not slow every load.
  const visiblePages = page.filter((r) => visible.has(r.id))
  // Counted from `page`. The capped `kids` sample would under-report.
  args.onInvisible?.(page.filter((r) => !visible.has(r.id)).map((r) => r.id))
  const badges = await mapBounded(visiblePages, 16, async (r) => {
    const hit = getCachedBadge(r.tenant_id, r.id)
    if (hit) return hit
    const fresh = await readPageBadges(fga, r.id).catch(() => ({ private: false, frozen: null as PageFreezeLevel | null }))
    setCachedBadge(r.tenant_id, r.id, fresh)
    return fresh
  })
  return {
    pages: visiblePages.map((r, i) => ({
      ...toPage(r), hasChildren: expandable.has(r.id), private: badges[i]!.private, frozen: badges[i]!.frozen,
    })),
    nextCursor,
    restarted,
  }
}

/**
 * Total siblings the path walk may rank, shared across the whole chain. When it runs out the answer
 * says `exhausted` and the sidebar stays put.
 */
export const PATH_SCAN_MAX = 2_000

/** One level of the path: the branch to fetch, and the cursor that puts the target's row inside it. */
export interface PagePathLevel {
  parentId: string | null
  /** null = the target is in the branch's first window, which is what the paint already fetched. */
  cursor: string | null
}

/**
 * For each ancestor branch, the cursor whose window contains the next row on the path to a page, so
 * the sidebar can reveal a deep child without paging through its siblings.
 *
 * Ranks are counted over the unfiltered SQL order, which is what `listBranch` pages over. A rank
 * taken after the authorization filter would name the wrong window. This reveals nothing a branch
 * fetch would not. Refusals match `listBranch`: one 404 for every case.
 */
export async function pathToPage(
  db: TenantDb,
  fga: OpenFgaClient,
  args: {
    spaceId: string
    pageId: string
    subject: string
    context?: { current_time: string }
    limit?: number
    /** Overrides PATH_SCAN_MAX in tests. */
    scanMax?: number
  },
): Promise<{ levels: PagePathLevel[]; exhausted: boolean }> {
  const notFound = () => Object.assign(new Error('not found'), { statusCode: 404 })
  // Same clamp as listBranch: the cursor is only correct for the window size actually fetched.
  const limit = Math.min(500, Math.max(1, args.limit ?? BRANCH_PAGE_LIMIT))

  const [target] = await db.sql<[{ space_id: string; deleted_at: Date | null }?]>`
    SELECT space_id, deleted_at FROM pages WHERE id = ${args.pageId}`
  if (!target || target.deleted_at || target.space_id !== args.spaceId) throw notFound()
  if (!(await checkRelation(fga, args.subject, 'view', { type: 'page', id: args.pageId }, args.context))) {
    throw notFound()
  }

  // Ancestors, root-first, with the same depth cap as paintTree.
  const rows = await db.sql<{ id: string; parent_id: string | null; depth: number }[]>`
    WITH RECURSIVE anc AS (
      SELECT id, parent_id, 0 AS depth FROM pages
       WHERE id = ${args.pageId} AND space_id = ${args.spaceId} AND deleted_at IS NULL
      UNION ALL
      SELECT p.id, p.parent_id, anc.depth + 1 FROM pages p
        JOIN anc ON p.id = anc.parent_id
       WHERE p.space_id = ${args.spaceId} AND p.deleted_at IS NULL AND anc.depth < ${MAX_PAGE_DEPTH}
    )
    SELECT id, parent_id, depth FROM anc ORDER BY depth DESC
  `
  // The walk hit the depth cap before the root, so there is no first level to anchor on.
  const top = rows[0]
  if (!top || top.parent_id) return { levels: [], exhausted: true }
  // Level i fetches the branch of chain[i-1] (the root for i = 0) and must contain chain[i].
  const chain = rows.map((r) => r.id)

  const levels: PagePathLevel[] = []
  let exhausted = false
  let budget = Math.max(1, args.scanMax ?? PATH_SCAN_MAX)
  for (let i = 0; i < chain.length; i++) {
    const childId = chain[i]!
    const parentId = i === 0 ? null : chain[i - 1]!
    // Same gate as listBranch. An unviewable ancestor truncates the path and the request still succeeds.
    const ok = parentId === null
      ? await canOpenSpaceRoot(fga, args.subject, args.spaceId, args.context)
      : await checkRelation(fga, args.subject, 'view', { type: 'page', id: parentId }, args.context)
    if (!ok) { exhausted = true; break }
    if (budget <= 0) { exhausted = true; break }
    // `sib` reads the branch exactly as listBranch does. The cursor is the last row of the window
    // before the target's (cursors are exclusive), encoded like listBranch's, never as an id.
    const [found] = await db.sql<[{ rank: string; cursor_position: number | null; cursor_at: string | null }?]>`
      WITH sib AS (
        SELECT p.id, p.position, extract(epoch from p.created_at)::text AS at,
               ROW_NUMBER() OVER (ORDER BY p.position, p.created_at) - 1 AS rn
        FROM pages p JOIN spaces s ON s.id = p.space_id
        WHERE p.space_id = ${args.spaceId} AND p.deleted_at IS NULL
          AND (s.home_page_id IS NULL OR p.id != s.home_page_id)
          AND ${parentId === null ? db.sql`p.parent_id IS NULL` : db.sql`p.parent_id = ${parentId}`}
        ORDER BY p.position, p.created_at
        LIMIT ${budget}
      ), t AS (SELECT rn FROM sib WHERE id = ${childId})
      SELECT t.rn::text AS rank,
             (SELECT s2.position FROM sib s2 WHERE s2.rn = (t.rn / ${limit}) * ${limit} - 1) AS cursor_position,
             (SELECT s2.at FROM sib s2 WHERE s2.rn = (t.rn / ${limit}) * ${limit} - 1) AS cursor_at
        FROM t`
    // Beyond the scan budget.
    if (!found) { exhausted = true; break }
    budget -= Number(found.rank) + 1
    const cursor = found.cursor_position != null && found.cursor_at != null
      ? encodePositionCursor(found.cursor_position, found.cursor_at)
      : null
    levels.push({ parentId, cursor })
  }
  return { levels, exhausted }
}

/** One breadcrumb entry: an ancestor's id and title, in root-to-immediate-parent order. */
export interface AncestorTitle { id: string; title: string; icon?: string } // icon only when the page has one

/**
 * Breadcrumb titles for the assistant panel's page cards. The ids come from a request body, so view
 * is re-checked on every origin as well as its ancestors.
 *
 * One recursive CTE walks every chain and one filterAuthorized call covers all ids, because two
 * concurrent calls can drop verdicts under load and turn into false denies.
 *
 * A breadcrumb is the longest fully visible root-first prefix: skipping a hidden ancestor would
 * reveal that something is there. Unknown or unviewable origins are omitted from the result. A `[]`
 * would mean "no ancestors".
 */
export async function pageAncestorTitles(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { spaceId: string; pageIds: string[]; subject: string; context?: { current_time: string } },
): Promise<Record<string, AncestorTitle[]>> {
  const ids = [...new Set(args.pageIds)].slice(0, 50)
  if (ids.length === 0) return {}

  const rows = await db.sql<{ origin_id: string; id: string; title: string; icon: string | null; depth: number }[]>`
    WITH RECURSIVE anc AS (
      SELECT id AS origin_id, id, parent_id, title, icon, 0 AS depth FROM pages
       WHERE id = ANY(${ids}) AND space_id = ${args.spaceId} AND deleted_at IS NULL
      UNION ALL
      SELECT anc.origin_id, p.id, p.parent_id, p.title, p.icon, anc.depth + 1 FROM pages p
        JOIN anc ON p.id = anc.parent_id
       WHERE p.space_id = ${args.spaceId} AND p.deleted_at IS NULL AND anc.depth < ${MAX_PAGE_DEPTH}
    )
    SELECT origin_id, id, title, icon, depth FROM anc ORDER BY origin_id, depth DESC
  `
  if (rows.length === 0) return {}

  // Root-first per origin. The origin's own row only confirms it exists, since the card already
  // shows its title.
  const chains = new Map<string, string[]>()
  const titleById = new Map<string, string>()
  const iconById = new Map<string, string>()
  for (const r of rows) {
    if (!chains.has(r.origin_id)) chains.set(r.origin_id, [])
    if (r.depth === 0) continue
    titleById.set(r.id, r.title)
    if (r.icon) iconById.set(r.id, r.icon)
    chains.get(r.origin_id)!.push(r.id)
  }

  const distinctAncestorIds = [...titleById.keys()]
  const originIds = [...chains.keys()]
  const authorized = await filterAuthorized(fga, args.subject, 'view', [...new Set([...originIds, ...distinctAncestorIds])], args.context)

  const out: Record<string, AncestorTitle[]> = {}
  for (const [originId, chain] of chains) {
    if (!authorized.has(originId)) continue
    const breadcrumb: AncestorTitle[] = []
    for (const ancestorId of chain) {
      if (!authorized.has(ancestorId)) break
      const icon = iconById.get(ancestorId)
      breadcrumb.push({ id: ancestorId, title: titleById.get(ancestorId)!, ...(icon ? { icon } : {}) })
    }
    out[originId] = breadcrumb
  }
  return out
}

/**
 * The tree's placeholder chains, fetched after the first paint because resolving them reads the
 * user's whole grant roster. Refusals match the branch route's 404.
 */
export async function branchPlaceholders(
  valkey: IORedis,
  db: TenantDb,
  fga: OpenFgaClient,
  args: {
    spaceId: string
    parentId: string | null
    subject: string
    tenantId: string
    groups: string[]
    context?: { current_time: string }
    /** A prior call's `placeholderCursor`, to resume that walk. */
    cursor?: string
  },
): Promise<{ placeholders: PlaceholderNode[]; placeholderCursor?: string; restarted: boolean }> {
  const notFound = () => Object.assign(new Error('not found'), { statusCode: 404 })
  if (args.parentId === null) {
    if (!(await canOpenSpaceRoot(fga, args.subject, args.spaceId, args.context))) {
      throw notFound()
    }
  } else {
    const [row] = await db.sql<[{ space_id: string; deleted_at: Date | null }?]>`
      SELECT space_id, deleted_at FROM pages WHERE id = ${args.parentId}`
    if (!row || row.deleted_at || row.space_id !== args.spaceId) throw notFound()
    if (!(await checkRelation(fga, args.subject, 'view', { type: 'page', id: args.parentId }, args.context))) {
      throw notFound()
    }
  }
  // Seeds: the branch's direct children the user cannot view. Finding them spends the resolver's
  // budget so it cannot become an unmetered walk.
  const budget = { left: PLACEHOLDER_NODE_MAX }
  const rows = await db.sql<{ id: string }[]>`
    SELECT p.id FROM pages p JOIN spaces s ON s.id = p.space_id
    WHERE p.space_id = ${args.spaceId} AND p.deleted_at IS NULL
      AND (s.home_page_id IS NULL OR p.id != s.home_page_id)
      AND ${args.parentId === null ? db.sql`p.parent_id IS NULL` : db.sql`p.parent_id = ${args.parentId}`}
    ORDER BY p.position, p.created_at
    LIMIT ${PLACEHOLDER_NODE_MAX}`
  budget.left -= rows.length
  const seen = new Set(await filterAuthorized(fga, args.subject, 'view', rows.map((r) => r.id), args.context))
  const invisibleChildIds = rows.filter((r) => !seen.has(r.id)).map((r) => r.id)

  // With every direct child visible (and the list not truncated), no placeholder can belong under
  // this branch: a chain can only enter invisible territory through one of its children. Skip the
  // expensive grant-roster walk. Not applied when resuming a cursor.
  if (!args.cursor && invisibleChildIds.length === 0 && rows.length < PLACEHOLDER_NODE_MAX) {
    return { placeholders: [], restarted: false }
  }

  const resolve = (cursor: string | undefined) => resolveTreePlaceholders(valkey, db, fga, {
    spaceId: args.spaceId, tenantId: args.tenantId, branchParentId: args.parentId,
    subject: args.subject, groups: args.groups,
    invisibleChildIds,
    budget,
    ...(args.context ? { context: args.context } : {}),
    ...(cursor ? { cursor } : {}),
    toPage: (row) => toPage(row as unknown as PageRow) as unknown as { id: string },
  })

  const first = await resolve(args.cursor)
  // The cursor's Valkey state expired: start over and set `restarted` so the client replaces what it
  // holds.
  if (first.status === 'expired') {
    const retried = await resolve(undefined)
    // Cannot be 'expired' without a cursor.
    const ok = retried as Extract<typeof retried, { status: 'ok' }>
    return { placeholders: ok.placeholders, placeholderCursor: ok.placeholderCursor, restarted: true }
  }
  return { placeholders: first.placeholders, placeholderCursor: first.placeholderCursor, restarted: false }
}

/** How many children one row's chevron probe may check. Bounds the extra cost at rows × cap. */
export const CHEVRON_PROBE_CAP = 3

export interface PaintedBranch { parentId: string | null; pages: Page[]; nextCursor: string | null }

/**
 * The first paint: the root branch plus each ancestor branch of the `open` page. `open` is only a
 * hint: a page in another space, missing or invisible yields the root branch alone, never an error,
 * so it cannot be used to probe ids. Response size grows with depth, independent of space size.
 *
 * The member sidebar does not send `open` (it uses pathToPage). API keys may.
 */
export async function paintTree(
  db: TenantDb,
  fga: OpenFgaClient,
  args: {
    spaceId: string
    subject: string
    context?: { current_time: string }
    open?: string | undefined
    limit?: number
  },
): Promise<{ branches: PaintedBranch[] }> {
  const one = async (parentId: string | null): Promise<PaintedBranch> => {
    const b = await listBranch(db, fga, {
      spaceId: args.spaceId, parentId, subject: args.subject,
      ...(args.context ? { context: args.context } : {}),
      ...(args.limit != null ? { limit: args.limit } : {}),
    })
    return { parentId, pages: b.pages, nextCursor: b.nextCursor }
  }

  const branches: PaintedBranch[] = [await one(null)]
  if (!args.open) return { branches }

  // Ancestors of the open page, root-first. listBranch would refuse a cross-space parent anyway, and
  // the space predicate keeps the walk inside the space.
  const rows = await db.sql<{ id: string }[]>`
    WITH RECURSIVE anc AS (
      SELECT id, parent_id, 0 AS depth FROM pages
       WHERE id = ${args.open} AND space_id = ${args.spaceId} AND deleted_at IS NULL
      UNION ALL
      SELECT p.id, p.parent_id, anc.depth + 1 FROM pages p
        JOIN anc ON p.id = anc.parent_id
       WHERE p.space_id = ${args.spaceId} AND p.deleted_at IS NULL AND anc.depth < ${MAX_PAGE_DEPTH}
    )
    SELECT id FROM anc WHERE depth > 0 ORDER BY depth DESC
  `
  // Each ancestor's branch, so its siblings show. The open page's own children are not painted.
  for (const r of rows) {
    // An unviewable ancestor truncates the paint and the request still succeeds.
    try {
      branches.push(await one(r.id))
    } catch {
      break
    }
  }
  return { branches }
}

/**
 * Drop anchors with no page and no anchored descendant, which would reveal a hidden node while
 * showing nothing. `nodes` is parent-before-child, so one backwards pass propagates upward.
 */
function anchoredPlaceholders(nodes: PlaceholderNode[]): PlaceholderNode[] {
  const anchors = new Set<string>()
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]!
    if (!n.pages.length && !anchors.has(n.token)) continue
    anchors.add(n.token)
    if (n.parentToken) anchors.add(n.parentToken)
  }
  return nodes.filter((n) => anchors.has(n.token))
}

/**
 * How many rows a guest's whole-space tree may show. The guest view draws it unvirtualised and fully
 * expanded. Hitting the cap is reported to the caller.
 */
export const GUEST_TREE_CAP = 500

/**
 * One unit of work in the guest tree walk. Discovering a parent's children and revealing each one
 * are separate stack items so the walk stays in DFS pre-order: revealing a whole batch at once would
 * produce level order.
 */
type GuestWorkItem =
  // Read this parent's direct children (resuming at `cursor`). With `childrenDone`, resolve its
  // invisible children into placeholder anchors instead (resuming at `phCursor`). One placeholder
  // result is revealed as a unit, so the cap may be overshot by up to PLACEHOLDER_NODE_MAX.
  | { kind: 'children'; parentId: string | null; cursor?: string; childrenDone?: boolean; phCursor?: string }
  // A visible page waiting to be counted and added.
  | { kind: 'reveal'; id: string }
interface GuestWalkState { pending: GuestWorkItem[] }

/**
 * The guest whole-space tree, walked branch by branch with listBranch in DFS pre-order and stopped
 * after GUEST_TREE_CAP visible pages. This avoids a view check on every page of a large space, and
 * unlike a flat SQL LIMIT it never re-parents a row whose parent was cut off.
 *
 * Children are always walked, and `hasChildren` is only a capped display hint. Visible pages under an
 * invisible parent (e.g. a published page in a draft folder) are found through
 * resolveGuestPlaceholders and returned as unnamed anchors, as in the member tree.
 *
 * At the cap the response carries a signed `nextCursor` to resume the walk. Resumption happens at
 * parent granularity so no page is shown twice, at the cost of a small overshoot of the cap.
 */
export async function listPagesGuestBounded(
  valkey: IORedis,
  db: TenantDb,
  fga: OpenFgaClient,
  args: {
    spaceId: string
    subject: string
    tenantId: string
    context?: { current_time: string }
    // Test overrides for GUEST_TREE_CAP and PLACEHOLDER_NODE_MAX.
    cap?: number
    placeholderBudget?: number
    /** A prior call's `nextCursor`, verbatim, to resume the same closure walk. */
    cursor?: string
  },
): Promise<{ pages: Page[]; placeholders: PlaceholderNode[]; truncated: boolean; nextCursor?: string }> {
  const cap = args.cap ?? GUEST_TREE_CAP
  const visible: Page[] = []
  // `shown` counts visible pages both in `visible` and under anchors. Counting `visible` alone would
  // let a space whose pages all sit under draft folders grow without bound.
  const placeholders: PlaceholderNode[] = []
  let shown = 0
  const toTreePage = (row: unknown) => toPage(row as PageRow) as unknown as { id: string; [k: string]: unknown }

  const cursorScope: PlaceholderCursorScope = {
    tenantId: args.tenantId, subject: args.subject, spaceId: args.spaceId, branchParentId: null,
  }
  const resumed = decodePlaceholderCursor<GuestWalkState>(args.cursor, cursorScope)
  const pending: GuestWorkItem[] = resumed?.pending ?? [{ kind: 'children', parentId: null }]
  let stopped: GuestWalkState | undefined

  // Reveal items carried over in a cursor may be stale and are re-checked. Ids discovered in this
  // call were just checked in a batch.
  const staleIds = new Set(
    resumed ? pending.filter((i): i is Extract<GuestWorkItem, { kind: 'reveal' }> => i.kind === 'reveal').map((i) => i.id) : [],
  )

  // A reveal item carries only the id, so fetch the row. A stale page that is no longer visible is
  // dropped along with its subtree.
  const revealPage = async (id: string, recheck: boolean): Promise<Page | undefined> => {
    if (recheck && !(await check(fga, args.subject, 'view', { type: 'page', id }, args.context))) return undefined
    const [row] = await db.sql<PageRow[]>`
      SELECT p.id, p.tenant_id, p.space_id, p.parent_id, p.title, p.position, p.created_at, p.updated_at,
             p.has_unpublished_changes, (p.published_at IS NOT NULL) AS published, p.task_done, p.task_total, p.icon
      FROM pages p WHERE p.id = ${id}`
    return row ? toPage(row) : undefined
  }

  try {
    outer: for (;;) {
      const item = pending.pop()
      if (!item) break

      if (item.kind === 'reveal') {
        // At the cap, put the item back for the next call.
        if (shown >= cap) { pending.push(item); stopped = { pending }; break outer }
        const revealed = await revealPage(item.id, staleIds.has(item.id))
        if (!revealed) continue
        visible.push(revealed); shown++
        pending.push({ kind: 'children', parentId: item.id })
        continue
      }

      if (!item.childrenDone) {
        // Read all of this parent's direct children. Each is revealed later from its own item.
        let cursor = item.cursor
        const invisibleIds: string[] = []
        // Pushed once, reversed, after the whole read, so later batches do not pop first.
        const discovered: string[] = []
        for (;;) {
          const branch = await listBranch(db, fga, {
            spaceId: args.spaceId, parentId: item.parentId, subject: args.subject, context: args.context,
            cursor, limit: BRANCH_PAGE_LIMIT, onInvisible: (ids) => invisibleIds.push(...ids),
          })
          for (const p of branch.pages) discovered.push(p.id)
          cursor = branch.nextCursor ?? undefined
          if (!cursor) break
        }
        for (let i = discovered.length - 1; i >= 0; i--) pending.push({ kind: 'reveal', id: discovered[i]! })
        if (!invisibleIds.length) continue

        // Resolve visible pages under the invisible children into anchors under `item.parentId`.
        // Without a cursor this cannot come back 'expired'.
        const firstResolved = await resolveGuestPlaceholders(valkey, db, fga, {
          spaceId: args.spaceId, branchParentId: item.parentId, subject: args.subject, context: args.context,
          invisibleChildIds: invisibleIds, toPage: toTreePage,
          budget: { left: args.placeholderBudget ?? PLACEHOLDER_NODE_MAX }, tenantId: args.tenantId,
        })
        const { placeholders: found, placeholderCursor } = firstResolved as Extract<typeof firstResolved, { status: 'ok' }>
        const surfaced: string[] = []
        let phExtra = false
        for (const node of found) {
          const kept: TreePage[] = []
          for (const pg of node.pages) {
            if (shown >= cap) { phExtra = true; break }
            kept.push(pg); shown++; surfaced.push(pg.id as string)
          }
          node.pages = kept
        }
        for (let i = surfaced.length - 1; i >= 0; i--) pending.push({ kind: 'children', parentId: surfaced[i]! })
        placeholders.push(...anchoredPlaceholders(found))
        if (placeholderCursor) {
          stopped = { pending: [...pending, { kind: 'children', parentId: item.parentId, childrenDone: true, phCursor: placeholderCursor }] }
          break outer
        }
        if (phExtra) { stopped = { pending }; break outer }
        continue
      }

      // Resuming placeholder resolution. This parent's direct children were handled in an earlier call.
      const resumedResolved = await resolveGuestPlaceholders(valkey, db, fga, {
        spaceId: args.spaceId, branchParentId: item.parentId, subject: args.subject, context: args.context,
        invisibleChildIds: [], toPage: toTreePage,
        budget: { left: args.placeholderBudget ?? PLACEHOLDER_NODE_MAX }, tenantId: args.tenantId,
        cursor: item.phCursor,
      })
      let resumedGuestResult: Extract<typeof resumedResolved, { status: 'ok' }>
      if (resumedResolved.status === 'expired') {
        // The placeholder cursor expired. Re-collect only the invisible child ids (revealing the
        // visible ones again would show them twice) and resolve afresh.
        let recoverCursor: string | undefined
        const recoveredInvisibleIds: string[] = []
        for (;;) {
          const branch = await listBranch(db, fga, {
            spaceId: args.spaceId, parentId: item.parentId, subject: args.subject, context: args.context,
            cursor: recoverCursor, limit: BRANCH_PAGE_LIMIT, onInvisible: (ids) => recoveredInvisibleIds.push(...ids),
          })
          recoverCursor = branch.nextCursor ?? undefined
          if (!recoverCursor) break
        }
        const recovered = await resolveGuestPlaceholders(valkey, db, fga, {
          spaceId: args.spaceId, branchParentId: item.parentId, subject: args.subject, context: args.context,
          invisibleChildIds: recoveredInvisibleIds, toPage: toTreePage,
          budget: { left: args.placeholderBudget ?? PLACEHOLDER_NODE_MAX }, tenantId: args.tenantId,
        })
        resumedGuestResult = recovered as Extract<typeof recovered, { status: 'ok' }>
      } else {
        resumedGuestResult = resumedResolved
      }
      const { placeholders: found, placeholderCursor } = resumedGuestResult
      const resumedSurfaced: string[] = []
      let resumedPhExtra = false
      for (const node of found) {
        const kept: TreePage[] = []
        for (const pg of node.pages) {
          if (shown >= cap) { resumedPhExtra = true; break }
          kept.push(pg); shown++; resumedSurfaced.push(pg.id as string)
        }
        node.pages = kept
      }
      for (let i = resumedSurfaced.length - 1; i >= 0; i--) pending.push({ kind: 'children', parentId: resumedSurfaced[i]! })
      placeholders.push(...anchoredPlaceholders(found))
      if (placeholderCursor) {
        stopped = { pending: [...pending, { kind: 'children', parentId: item.parentId, childrenDone: true, phCursor: placeholderCursor }] }
        break outer
      }
      if (resumedPhExtra) { stopped = { pending }; break outer }
    }
  } catch (err) {
    // A root 404 (e.g. an expired link) means nothing is visible, and this route answers 200 with an
    // empty list. A 404 after pages were found (counted by `shown`, which includes anchored pages)
    // is a real error.
    if ((err as { statusCode?: number }).statusCode !== 404 || shown > 0) throw err
    return { pages: visible, placeholders, truncated: false }
  }

  if (stopped) {
    return { pages: visible, placeholders, truncated: true, nextCursor: encodePlaceholderCursor(stopped, cursorScope) }
  }
  return { pages: visible, placeholders, truncated: false }
}

/** How many pages one flat listing may carry. */
export const FLAT_PAGES_LIMIT = 200

/**
 * The space's pages as a flat, keyset-paged list (for the MCP `list_pages` tool).
 *
 * Gated on the space root like listBranch: without it, a caller who cannot open the space would get
 * no pages but still a `nextCursor`, revealing that pages exist. A member with only per-page grants
 * therefore gets 404 here, as in the tree.
 */
export async function listPagesFlat(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { spaceId: string; subject: string; context?: { current_time: string }; limit?: number; cursor?: string; parentId?: string },
): Promise<{ pages: Page[]; nextCursor: string | null }> {
  if (!(await canOpenSpaceRoot(fga, args.subject, args.spaceId, args.context))) {
    throw Object.assign(new Error('not found'), { statusCode: 404 })
  }
  // Only the pages directly under one page. A parent the caller cannot open answers like a missing one.
  if (args.parentId !== undefined && !(await check(fga, args.subject, 'view', { type: 'page', id: args.parentId }, args.context))) {
    throw Object.assign(new Error('parent not found'), { statusCode: 404, code: 'parent_not_found' })
  }
  const limit = Math.min(1000, Math.max(1, args.limit ?? FLAT_PAGES_LIMIT))
  // An undecodable cursor restarts from the top.
  const anchor = args.cursor ? decodePositionCursor(args.cursor) : null
  const rows = await db.sql<PageRow[]>`
    SELECT p.id, p.tenant_id, p.space_id, p.parent_id, p.title, p.position, p.created_at, p.updated_at,
           extract(epoch from p.created_at)::text AS created_epoch,
           p.has_unpublished_changes, (p.published_at IS NOT NULL) AS published, p.task_done, p.task_total, p.icon
    FROM pages p JOIN spaces s ON s.id = p.space_id
    WHERE p.space_id = ${args.spaceId} AND p.deleted_at IS NULL
      AND (s.home_page_id IS NULL OR p.id != s.home_page_id)
      ${args.parentId !== undefined ? db.sql`AND p.parent_id = ${args.parentId}` : db.sql``}
      ${anchor ? db.sql`AND (p.position, p.created_at) > (${anchor.position}, to_timestamp(${anchor.at}::numeric))` : db.sql``}
    ORDER BY p.position, p.created_at
    LIMIT ${limit + 1}
  `
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  // From the last SQL row, even if it was not visible (see listBranch).
  const lastRow = page[page.length - 1]
  const visible = new Set(await filterAuthorized(fga, args.subject, 'view', page.map((r) => r.id), args.context))
  return {
    pages: page.filter((r) => visible.has(r.id)).map(toPage),
    nextCursor: hasMore && lastRow ? encodePositionCursor(lastRow.position, lastRow.created_epoch!) : null,
  }
}

/**
 * How many SQL batches one overview request may scan for rows the caller can open. A short page
 * still carries `nextCursor`, so nothing is skipped.
 */
export const PAGES_OVERVIEW_SCAN_ROUNDS = 20

export async function listSpacePagesOverview(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { spaceId: string; userId: string; limit?: number; cursor?: string; q?: string },
): Promise<PageOverviewPage> {
  const subject = `user:${args.userId}`
  const canManage = await check(fga, subject, 'manage', { type: 'space', id: args.spaceId })
  // 404, so the space's existence is not revealed.
  if (!canManage) throw Object.assign(new Error('not found'), { statusCode: 404 })
  const limit = Math.min(200, Math.max(1, args.limit ?? PAGES_OVERVIEW_LIMIT))
  let after = decodeCursor(args.cursor)
  const q = (args.q ?? '').trim()
  type Row = { id: string; title: string; published: boolean; has_unpublished_changes: boolean; link_count: number; position: number }
  // Space managers cannot view every page (private pages, restrictions, others' drafts), so each row
  // is view-checked. Keep reading batches until the page is full, so filtering does not end the
  // infinite scroll early.
  const kept: Row[] = []
  let lastScanned: Row | undefined
  for (let round = 0; round < PAGES_OVERVIEW_SCAN_ROUNDS; round++) {
    const rows = await db.sql<Row[]>`
      SELECT p.id, p.title, (p.published_at IS NOT NULL) AS published, p.has_unpublished_changes, p.position,
             count(sl.id) FILTER (WHERE sl.revoked_at IS NULL)::int AS link_count
      FROM pages p
      LEFT JOIN share_links sl ON sl.resource_type = 'page' AND sl.resource_id = p.id
      WHERE p.space_id = ${args.spaceId} AND p.deleted_at IS NULL
        ${q ? db.sql`AND p.title ILIKE ${'%' + q + '%'}` : db.sql``}
        ${after ? db.sql`AND (p.position, p.id) > (${after.position}, ${after.id})` : db.sql``}
      GROUP BY p.id, p.title, p.published_at, p.has_unpublished_changes, p.position, p.created_at
      ORDER BY p.position, p.id
      LIMIT ${limit + 1}
    `
    const visible = rows.length ? await filterAuthorized(fga, subject, 'view', rows.map((r) => r.id)) : new Set<string>()
    for (const r of rows) {
      if (kept.length === limit) return { items: await withGrantCounts(fga, kept), nextCursor: encodeCursor(lastScanned!.position, lastScanned!.id) }
      lastScanned = r
      if (visible.has(r.id)) kept.push(r)
    }
    if (rows.length <= limit) return { items: await withGrantCounts(fga, kept), nextCursor: null }
    after = { position: lastScanned!.position, id: lastScanned!.id }
  }
  // Scan budget spent. The client continues from the last row read.
  return { items: await withGrantCounts(fga, kept), nextCursor: lastScanned ? encodeCursor(lastScanned.position, lastScanned.id) : null }
}

async function withGrantCounts(
  fga: OpenFgaClient,
  rows: { id: string; title: string; published: boolean; has_unpublished_changes: boolean; link_count: number }[],
): Promise<PageOverview[]> {
  const out: PageOverview[] = []
  for (const r of rows) {
    const tuples = await readObjectTuples(fga, `page:${r.id}`)
    let grantCount = 0
    for (const key of tuples) {
      if (!key || capForFgaRelation(key.relation) === null) continue
      if (!/^user:[^*\s]+$/.test(key.user) && !/^group:[^\s]+#member$/.test(key.user)) continue
      grantCount++
    }
    out.push({ id: r.id, title: r.title, published: r.published, hasUnpublishedChanges: r.has_unpublished_changes, grantCount, linkCount: r.link_count })
  }
  return out
}

// After a move that leaves the page private: remove public grants from its subtree, and, when the move is
// what made it private, its share links too, as setPagePrivate does. The public grants are looked for on
// every such move, so repeating one that failed half-way finishes it. Links that were made while the page
// was private stay.
async function applyMoveIntoPrivacy(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { rootId: string; tenantId: string; userId: string; revokeLinks: boolean; wasDeliverable: Map<string, boolean> },
): Promise<void> {
  const subtree = [args.rootId, ...(await descendantIds(db.sql, args.rootId))]
  // As in setPagePrivate, a failed strip leaves the page world-readable and is reported.
  const stillPublic: string[] = []
  for (const id of subtree) {
    try {
      if (!(await hasPublicGrant(fga, id))) continue
      const oid = await db.tx(async (tx) => {
        const o = await enqueueOutbox(tx, { tenantId: args.tenantId, pageId: id, operation: 'upsert' })
        await stripPublicGrant(fga, id)
        return o
      })
      processOutboxAsync(driver, oid, { tenantId: args.tenantId, pageId: id, operation: 'upsert' })
    } catch {
      stillPublic.push(id)
    }
  }
  if (args.revokeLinks) {
    for (const id of subtree) {
      const { revoked } = await revokeResourceShareLinks(db, fga, { type: 'page', id }, args.tenantId, args.userId)
      // Deliverability was read by the caller before the move.
      for (const link of revoked) emit({ type: 'share_link.revoked', tenantId: args.tenantId, shareLinkId: link.id, pageId: link.pageId, actorId: args.userId, pageWasDeliverable: args.wasDeliverable.get(link.pageId) ?? false })
    }
  }
  if (stillPublic.length) {
    console.error('[applyMoveIntoPrivacy] public grant survived — these pages are still anonymously readable', { rootId: args.rootId, stillPublic })
    throw Object.assign(new Error('the move made this subtree private, but a public grant could not be removed'), {
      statusCode: 500, code: 'public_grant_not_removed', pages: stillPublic,
    })
  }
}
// Parent-chain CTEs stop at PAGE_TREE_WALK_CAP and treat reaching it as an error. A parent cycle
// would otherwise spin forever holding a pooled connection, and a silent clamp would make the
// create/move depth checks approve what they should refuse. Valid trees never reach the cap.

function pageTreeCorrupt(where: string, id: string): Error {
  console.error('[pageTreeWalk] parent chain exceeded PAGE_TREE_WALK_CAP — the page tree is corrupt (parent cycle or over-deep rows)', { where, id })
  return Object.assign(new Error('page tree is corrupt — a parent walk exceeded the structural cap'), {
    statusCode: 500, code: 'page_tree_corrupt',
  })
}

// Takes a Sql tag so movePage can run it inside its locked transaction.
export async function descendantIds(sql: Sql, rootId: string): Promise<string[]> {
  const rows = await sql<{ id: string; depth: number }[]>`
    WITH RECURSIVE d AS (
      SELECT id, 1 AS depth FROM pages WHERE parent_id = ${rootId}
      UNION ALL
      SELECT p.id, d.depth + 1 FROM pages p JOIN d ON p.parent_id = d.id
       WHERE d.depth < ${PAGE_TREE_WALK_CAP}
    )
    SELECT id, depth FROM d
  `
  if (rows.some((r) => r.depth >= PAGE_TREE_WALK_CAP)) throw pageTreeCorrupt('descendantIds', rootId)
  return rows.map((r) => r.id)
}

// Maximum nesting depth, enforced on create and move. Inherited authz resolves about one hop per
// level, and OpenFGA's default resolution depth is 25.
export const MAX_PAGE_DEPTH = 10 // 0-indexed: a top-level page is depth 0, so up to 11 nesting levels.

// The +2 margin lets older rows slightly past MAX_PAGE_DEPTH still answer. A cycle always reaches it.
export const PAGE_TREE_WALK_CAP = MAX_PAGE_DEPTH + 2

// Depth of a page = its number of ancestors (0 for a top-level page). Walks parent_id up to the root.
export async function ancestorDepth(sql: Sql, id: string): Promise<number> {
  const rows = await sql<{ parent_id: string | null; depth: number }[]>`
    WITH RECURSIVE anc AS (
      SELECT parent_id, 0 AS depth FROM pages WHERE id = ${id}
      UNION ALL
      SELECT p.parent_id, anc.depth + 1 FROM pages p JOIN anc ON p.id = anc.parent_id
       WHERE anc.parent_id IS NOT NULL AND anc.depth < ${PAGE_TREE_WALK_CAP}
    )
    SELECT parent_id, depth FROM anc
  `
  if (rows.some((r) => r.depth >= PAGE_TREE_WALK_CAP)) throw pageTreeCorrupt('ancestorDepth', id)
  return rows.filter((r) => r.parent_id != null).length
}

// `start` and every ancestor above it (empty for null).
async function selfAndAncestorIds(sql: Sql, start: string | null): Promise<string[]> {
  if (!start) return []
  const rows = await sql<{ id: string; depth: number }[]>`
    WITH RECURSIVE anc AS (
      SELECT id, parent_id, 0 AS depth FROM pages WHERE id = ${start}
      UNION ALL
      SELECT p.id, p.parent_id, anc.depth + 1 FROM pages p JOIN anc ON p.id = anc.parent_id
       WHERE anc.depth < ${PAGE_TREE_WALK_CAP}
    )
    SELECT id, depth FROM anc
  `
  if (rows.some((r) => r.depth >= PAGE_TREE_WALK_CAP)) throw pageTreeCorrupt('selfAndAncestorIds', start)
  return rows.map((r) => r.id)
}

async function cascadingGrants(fga: OpenFgaClient, pageIds: string[]): Promise<{ managers: Set<string>; grants: Set<string> }> {
  const leaves = new Set<string>(PARENT_CASCADING_LEAVES)
  const managers = new Set<string>()
  const grants = new Set<string>()
  for (const id of pageIds) {
    for (const t of await readObjectTuples(fga, `page:${id}`)) {
      if (!leaves.has(t.relation)) continue
      grants.add(`${t.relation}|${t.user}`)
      if (t.relation === 'manage_direct') managers.add(t.user)
    }
  }
  return { managers, grants }
}

// Whether the destination's ancestors carry a cascading grant the origin's do not. A principal
// with manage_direct on the origin chain is not widened by anything. A destination inside the page's
// own subtree returns false, because the cycle check refuses that move.
export async function moveWidensInheritedGrants(sql: Sql, fga: OpenFgaClient, pageId: string, oldParent: string | null, newParent: string | null): Promise<boolean> {
  if (oldParent === newParent) return false
  const [oldChain, newChain] = await Promise.all([selfAndAncestorIds(sql, oldParent), selfAndAncestorIds(sql, newParent)])
  if (newChain.includes(pageId)) return false
  const shared = new Set(oldChain)
  const added = newChain.filter((id) => !shared.has(id))
  if (added.length === 0) return false
  const gained = await cascadingGrants(fga, added)
  if (gained.grants.size === 0) return false
  const had = await cascadingGrants(fga, oldChain)
  for (const g of gained.grants) {
    const user = g.slice(g.indexOf('|') + 1)
    if (!had.grants.has(g) && !had.managers.has(user)) return true
  }
  return false
}

// The deepest descendant's distance below `id` (0 for a leaf).
export async function subtreeHeight(sql: Sql, id: string): Promise<number> {
  const [r] = await sql<[{ h: number }]>`
    WITH RECURSIVE d AS (
      SELECT id, 0 AS lvl FROM pages WHERE id = ${id}
      UNION ALL
      SELECT p.id, d.lvl + 1 FROM pages p JOIN d ON p.parent_id = d.id
       WHERE d.lvl < ${PAGE_TREE_WALK_CAP}
    )
    SELECT COALESCE(MAX(lvl), 0)::int AS h FROM d
  `
  const h = r?.h ?? 0
  if (h >= PAGE_TREE_WALK_CAP) throw pageTreeCorrupt('subtreeHeight', id)
  return h
}

// Re-point every page's `page#space` tuple from oldSpace to newSpace. The old ones go first and the
// parent changes in between, so a failure leaves the page in no space (invisible), never in both and
// never outside its folder's privacy while still in a space. The caller's tx rolls the DB back so the
// move can be retried. A published page with no space tuple is one an earlier attempt left there.
async function swapSpaceTuples(
  fga: OpenFgaClient,
  oldSpace: string,
  newSpace: string,
  pageIds: string[],
  reparent: () => Promise<void>,
): Promise<void> {
  const deletes: { user: string; relation: string; object: string }[] = []
  const writes: { user: string; relation: string; object: string }[] = []
  for (const id of pageIds) {
    // Paginated, or a missed old tuple would leave the page behind.
    const keys = await readObjectTuples(fga, `page:${id}`)
    const hadOld = keys.some((k) => k.relation === 'space' && k.user === `space:${oldSpace}`)
    const published = keys.some((k) => k.relation === 'published')
    // Drafts have no page#space. Leave them unlinked so publishing still gates them.
    if (!hadOld && !published) continue
    if (hadOld) deletes.push({ user: `space:${oldSpace}`, relation: 'space', object: `page:${id}` })
    if (!keys.some((k) => k.relation === 'space' && k.user === `space:${newSpace}`)) {
      writes.push({ user: `space:${newSpace}`, relation: 'space', object: `page:${id}` })
    }
  }
  if (deletes.length) await deleteTuples(fga, deletes)
  await reparent()
  if (writes.length) await writeTuples(fga, writes)
}

// Move or reorder a page, optionally into another space.
//
// Within a space this needs `edit` (or `manage` when effective privacy or inherited grants change).
// Across spaces the whole subtree moves and needs `manage` on the page plus `edit` on the
// destination. The FGA writes run last inside the DB tx, so a failure rolls the DB back.
interface MovePageArgs {
  // Merge-patch semantics: `undefined` keeps the value, `null` means top level / first position.
  // Across spaces an absent parentId means top level.
  pageId: string; userId: string; parentId?: string | null | undefined; afterId?: string | null | undefined; spaceId?: string | null
}
export async function movePage(db: TenantDb, fga: OpenFgaClient, driver: SearchDriver, args: MovePageArgs): Promise<Page> {
  // Permission is decided before the lock, on where the page is and whether it is private. If either
  // changed by the time the lock is held, decide again.
  for (let attempt = 0; attempt < 5; attempt++) {
    const moved = await tryMovePage(db, fga, driver, args)
    if (moved) return moved
  }
  throw Object.assign(new Error('the page was moved at the same time'), { statusCode: 409, code: 'page_moved_concurrently' })
}

const MOVE_RACED = Symbol('move raced')

async function tryMovePage(db: TenantDb, fga: OpenFgaClient, driver: SearchDriver, args: MovePageArgs): Promise<Page | null> {
  const [page] = await db.sql<(PageRow & { deleted_at: Date | null })[]>`
    SELECT id, tenant_id, space_id, parent_id, title, position, created_at, updated_at, deleted_at
    FROM pages WHERE id = ${args.pageId}
  `
  // A trashed page answers 404 like a missing one.
  if (!page || page.deleted_at) throw Object.assign(new Error('not found'), { statusCode: 404 })

  // Check the caller first so destination errors are never shown to someone who cannot move the
  // page. The exact capability is checked further down.
  const mayMove = (await check(fga, `user:${args.userId}`, 'edit', { type: 'page', id: args.pageId }))
    || (await check(fga, `user:${args.userId}`, 'manage', { type: 'page', id: args.pageId }))
  if (!mayMove) throw Object.assign(new Error('forbidden'), { statusCode: 403 })

  const spaceChanging = args.spaceId != null && args.spaceId !== page.space_id
  const newParent = args.parentId === undefined ? (spaceChanging ? null : page.parent_id) : args.parentId
  let targetSpace = args.spaceId ?? page.space_id
  // Only a newly named parent needs validating.
  if (newParent && args.parentId !== undefined) {
    const [p] = await db.sql<{ space_id: string; deleted_at: Date | null }[]>`SELECT space_id, deleted_at FROM pages WHERE id = ${newParent}`
    // Trashed and unviewable parents count as absent.
    if (!p || p.deleted_at || !(await check(fga, `user:${args.userId}`, 'view', { type: 'page', id: newParent }))) throw Object.assign(new Error('parent not found'), { statusCode: 400 })
    if (args.spaceId != null && p.space_id !== args.spaceId) {
      throw Object.assign(new Error('parent not in target space'), { statusCode: 400 })
    }
    targetSpace = p.space_id
  }
  const crossSpace = targetSpace !== page.space_id

  // The space home stays at the root, and nothing can be moved under it.
  const [homeOfTarget] = await db.sql<[{ home_page_id: string | null }?]>`SELECT home_page_id FROM spaces WHERE id = ${targetSpace}`
  const [homeOfSource] = crossSpace
    ? await db.sql<[{ home_page_id: string | null }?]>`SELECT home_page_id FROM spaces WHERE id = ${page.space_id}`
    : [homeOfTarget]
  if (homeOfSource?.home_page_id === args.pageId && newParent != null) {
    throw Object.assign(new Error('the space home is a leaf (v1) — it cannot be nested'), { statusCode: 400 })
  }
  if (newParent != null && homeOfTarget?.home_page_id === newParent) {
    throw Object.assign(new Error('the space home is a leaf (v1) — pages cannot be moved under it'), { statusCode: 400 })
  }

  // Moving into or out of a private folder changes effective privacy, which requires `manage`.
  const readPrivacy = async (): Promise<{ wasPrivate: boolean; willBePrivate: boolean }> => ({
    wasPrivate: await isEffectivelyPrivate(fga, args.pageId),
    willBePrivate: (await readPagePrivate(fga, args.pageId)) || (newParent ? await isEffectivelyPrivate(fga, newParent) : false),
  })
  const { wasPrivate, willBePrivate } = await readPrivacy()
  const effChanged = wasPrivate !== willBePrivate
  if (crossSpace) {
    const [canManage, canEditDest] = await Promise.all([
      check(fga, `user:${args.userId}`, 'manage', { type: 'page', id: args.pageId }),
      check(fga, `user:${args.userId}`, 'edit', { type: 'space', id: targetSpace }),
    ])
    if (!canManage || !canEditDest) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  } else {
    const need = effChanged ? 'manage' : 'edit'
    const ok = await check(fga, `user:${args.userId}`, need, { type: 'page', id: args.pageId })
    if (!ok) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
    // Re-parenting confers the destination's cascading grants. An edit-only mover must not hand
    // anyone (including themselves) a grant they could not write directly.
    if (need === 'edit' && await moveWidensInheritedGrants(db.sql, fga, args.pageId, page.parent_id, newParent)
      && !(await check(fga, `user:${args.userId}`, 'manage', { type: 'page', id: args.pageId }))) {
      throw Object.assign(new Error('forbidden'), { statusCode: 403 })
    }
  }

  // Moving into private revokes share links, and the webhook drain would suppress those events
  // once the page is private, so record deliverability before re-pointing the parent.
  const movePrivatiseWasDeliverable = new Map<string, boolean>()
  if (effChanged && willBePrivate) {
    for (const id of [args.pageId, ...(await descendantIds(db.sql, args.pageId))]) {
      movePrivatiseWasDeliverable.set(id, (await pageEventDisposition(fga, { pageId: id })) === 'deliver')
    }
  }
  // Likewise for `page.moved` when the move made the page private.
  const movedSettled = effChanged && willBePrivate
    ? { pageWasDeliverable: movePrivatiseWasDeliverable.get(args.pageId) ?? false }
    : {}

  // An unviewable sibling answers like a missing one.
  if (args.afterId != null && !(await check(fga, `user:${args.userId}`, 'view', { type: 'page', id: args.afterId }))) {
    throw Object.assign(new Error('afterId is not a sibling'), { statusCode: 400 })
  }

  if (newParent === args.pageId) throw Object.assign(new Error('cannot nest under itself'), { statusCode: 400 })

  // Checks and write share one tx under a per-space advisory lock: otherwise "A under B" and
  // "B under A" could both pass and create a cycle. Cross-space moves lock both spaces in sorted order
  // to avoid deadlock.
  const structuralGuards = async (tx: Sql): Promise<void> => {
    await lockPageTree(tx, [page.space_id, targetSpace])
    const [now] = await tx<[{ space_id: string; parent_id: string | null; deleted_at: Date | null }?]>`
      SELECT space_id, parent_id, deleted_at FROM pages WHERE id = ${args.pageId}`
    if (!now || now.deleted_at || now.space_id !== page.space_id || now.parent_id !== page.parent_id) throw MOVE_RACED
    if (newParent) {
      const [p] = await tx<[{ space_id: string; deleted_at: Date | null }?]>`SELECT space_id, deleted_at FROM pages WHERE id = ${newParent}`
      if (!p || p.space_id !== targetSpace || (p.deleted_at && args.parentId !== undefined)) throw MOVE_RACED
    }
    const privacy = await readPrivacy()
    if (privacy.wasPrivate !== wasPrivate || privacy.willBePrivate !== willBePrivate) throw MOVE_RACED
    if (newParent) {
      if ((await descendantIds(tx, args.pageId)).includes(newParent)) {
        throw Object.assign(new Error('cannot nest under own descendant'), { statusCode: 400 })
      }
      if ((await ancestorDepth(tx, newParent)) + 1 + (await subtreeHeight(tx, args.pageId)) > MAX_PAGE_DEPTH) {
        throw Object.assign(new Error(`max nesting depth (${MAX_PAGE_DEPTH}) exceeded`), { statusCode: 400 })
      }
    }
  }

  // Position after afterId. A collapsed gap is re-spread first in the same tx.
  const computePosition = async (tx: Sql): Promise<number> => {
    const sibs = await tx<{ id: string; position: number }[]>`
      SELECT id, position FROM pages
      WHERE space_id = ${targetSpace} AND parent_id IS NOT DISTINCT FROM ${newParent} AND id <> ${args.pageId}
      ORDER BY position, created_at
    `
    let before: number | null = null
    let after: number | null = null
    // Absent `afterId` + same sibling group = "leave the position alone".
    if (args.afterId === undefined && targetSpace === page.space_id && newParent === page.parent_id) return page.position
    if (args.afterId == null) {
      after = sibs[0]?.position ?? null
    } else {
      const idx = sibs.findIndex((s) => s.id === args.afterId)
      if (idx === -1) throw Object.assign(new Error('afterId is not a sibling'), { statusCode: 400 })
      before = sibs[idx].position
      after = sibs[idx + 1]?.position ?? null
    }
    if (gapCollapsed(before, after)) {
      const fresh = await rebalanceSiblings(tx, targetSpace, newParent, args.pageId)
      if (args.afterId == null) { before = null; after = fresh[0]?.position ?? null }
      else { const i = fresh.findIndex((s) => s.id === args.afterId); before = fresh[i]!.position; after = fresh[i + 1]?.position ?? null }
    }
    return positionBetween(before, after)
  }

  const oldSpace = page.space_id
  const outboxIds: { id: string; pageId: string }[] = []
  let subtree: string[] = []
  let row: PageRow
  try {
    row = await db.tx(async (tx) => {
      await structuralGuards(tx)
      const position = await computePosition(tx)
      subtree = [args.pageId, ...(await descendantIds(tx, args.pageId))]
      if (crossSpace) await tx`UPDATE pages SET space_id = ${targetSpace} WHERE id IN ${tx(subtree)}`
      const [r] = await tx<PageRow[]>`
        UPDATE pages SET parent_id = ${newParent}, position = ${position}
        WHERE id = ${args.pageId}
        RETURNING id, tenant_id, space_id, parent_id, title, position, created_at, updated_at
      `
      // The indexed viewer set changes with the space and with privacy.
      if (crossSpace || effChanged) {
        for (const id of subtree) {
          outboxIds.push({ id: await enqueueOutbox(tx, { tenantId: page.tenant_id, pageId: id, operation: 'upsert' }), pageId: id })
        }
      }
      // FGA last: a throw here rolls back every DB write above. The parent is reconciled even when the
      // row did not change, so repeating a half-finished move repairs it.
      const reparent = () => reconcilePageParent(fga, args.pageId, newParent)
      if (crossSpace) await swapSpaceTuples(fga, oldSpace, targetSpace, subtree, reparent)
      else await reparent()
      return r!
    })
  } catch (e) {
    if (e === MOVE_RACED) return null
    throw e
  }
  // Strip before the already-enqueued reindex runs. A grant that could not be removed is raised after it,
  // so the index still reflects the move.
  let stripFailure: unknown
  if (willBePrivate) {
    await applyMoveIntoPrivacy(db, fga, driver, { rootId: args.pageId, tenantId: page.tenant_id, userId: args.userId, revokeLinks: effChanged, wasDeliverable: movePrivatiseWasDeliverable })
      .catch((e) => { stripFailure = e })
  }
  for (const o of outboxIds) processOutboxAsync(driver, o.id, { tenantId: page.tenant_id, pageId: o.pageId, operation: 'upsert' })
  if (stripFailure) throw stripFailure
  // A move into a public space, or out of a private folder in one, opens the subtree to the anonymous reader.
  if (crossSpace || (effChanged && !willBePrivate)) await rebakeListSnapshots(db, fga, { pageIds: subtree })
  if (effChanged) invalidatePageBadge(page.tenant_id, args.pageId)
  emit({ type: 'page.moved', tenantId: page.tenant_id, pageId: page.id, actorId: args.userId, ...movedSettled })
  return toPage(row)
}

// ── page trash (soft delete) ─────────────────────────────────────────────────
//
// Trashing writes the `trashed` marker pair on the subtree, which hides it from view/edit/comment
// (404, like a missing page), and stamps the rows for the trash UI and retention sweep. Grants are
// untouched, so restore brings access back as it was. manage is not subtracted because it authorizes
// listing, restore and purge. Open collab sessions lose `edit` but are not disconnected.

export const TRASH_RETENTION_DAYS = 30

// Which deletion pathways exist. It never decides who may delete. Checked after the FGA gate so the 400 reveals
// nothing. Space override, then tenant default, then 'trash_only'.
export type DeleteMode = 'trash_only' | 'both' | 'direct_only'
export const DELETE_MODES: readonly DeleteMode[] = ['trash_only', 'both', 'direct_only']
export async function resolveDeleteMode(db: TenantDb, spaceId: string): Promise<DeleteMode> {
  const [row] = await db.sql<[{ mode: string | null; tenant_mode: string | null }?]>`
    SELECT s.delete_mode AS mode, (SELECT delete_mode FROM tenant_settings LIMIT 1) AS tenant_mode
    FROM spaces s WHERE s.id = ${spaceId}
  `
  const v = row?.mode ?? row?.tenant_mode ?? 'trash_only'
  return (DELETE_MODES as readonly string[]).includes(v) ? (v as DeleteMode) : 'trash_only'
}

const TRASHED_MARKERS = (pageId: string) => [
  { user: 'user:*', relation: 'trashed', object: `page:${pageId}` },
  { user: 'share_link:*', relation: 'trashed', object: `page:${pageId}` },
]

// Move a page and its subtree to the trash. Markers go first (revocation), then the row stamps and
// search removal. If stamping fails the markers are removed again so no page is left invisible but
// absent from the trash. Idempotent and retryable.
export async function trashPage(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  // onlyIfAlone: refuse with 409 `has_children` when visible descendants would go along.
  args: { pageId: string; userId: string; onlyIfAlone?: boolean },
): Promise<void> {
  // `delete` or `trash`. A caller with only `trash` must also hold it on every descendant.
  const holdsDelete = await check(fga, `user:${args.userId}`, 'delete', { type: 'page', id: args.pageId })
  if (!holdsDelete && !(await check(fga, `user:${args.userId}`, 'trash', { type: 'page', id: args.pageId }))) {
    throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  }
  const [meta] = await db.sql<[{ tenant_id: string; space_id: string; deleted_root_id: string | null }?]>`
    SELECT tenant_id, space_id, deleted_root_id FROM pages WHERE id = ${args.pageId}
  `
  if (!meta) throw Object.assign(new Error('not found'), { statusCode: 404 })
  if (meta.deleted_root_id) return
  if ((await resolveDeleteMode(db, meta.space_id)) === 'direct_only') {
    throw Object.assign(new Error('the trash pathway is disabled by policy'), { statusCode: 400, reason: 'delete_mode' })
  }
  const subtree = [args.pageId, ...(await descendantIds(db.sql, args.pageId))]
  if (args.onlyIfAlone && subtree.length > 1) {
    const live = (await db.sql<{ id: string }[]>`SELECT id FROM pages WHERE id = ANY(${subtree.slice(1)}) AND deleted_root_id IS NULL`).map((r) => r.id)
    const count = (await filterAuthorized(fga, `user:${args.userId}`, 'view', live)).size
    if (count > 0) throw Object.assign(new Error('the page has pages under it'), { statusCode: 409, code: 'has_children', count })
  }
  if (!holdsDelete) {
    for (const id of subtree.slice(1)) {
      if (!(await check(fga, `user:${args.userId}`, 'trash', { type: 'page', id }))) {
        throw Object.assign(new Error('forbidden'), { statusCode: 403, reason: 'trash_subtree' })
      }
    }
  }
  // Skip rows already in the trash under an older root, which keep their own deleted_root_id.
  const fresh = (await db.sql<{ id: string }[]>`
    SELECT id FROM pages WHERE id = ANY(${subtree}) AND deleted_root_id IS NULL
  `).map((r) => r.id)
  if (fresh.length === 0) return
  // Only an existing tuple is tolerated. Not the generic invalid-input code, which a model mismatch
  // also returns. Ignoring that would trash the row without revoking access.
  for (const id of fresh) await addGrants(fga, TRASHED_MARKERS(id))
  try {
    const outboxIds: { id: string; pageId: string }[] = []
    await db.tx(async (tx) => {
      await tx`
        UPDATE pages SET deleted_at = now(), deleted_by = ${args.userId}, deleted_root_id = ${args.pageId}
        WHERE id = ANY(${fresh})
      `
      for (const id of fresh) {
        outboxIds.push({ id: await enqueueOutbox(tx, { tenantId: meta.tenant_id, pageId: id, operation: 'delete' }), pageId: id })
      }
    })
    for (const o of outboxIds) processOutboxAsync(driver, o.id, { tenantId: meta.tenant_id, pageId: o.pageId, operation: 'delete' })
  } catch (e) {
    // Best-effort compensation. The request fails either way. A marker left behind is logged, since the
    // page stays hidden until the trash request is repeated.
    await removeGrants(fga, fresh.flatMap(TRASHED_MARKERS)).catch((err) => {
      console.error('[trashPage] the page is hidden but not in the trash: its markers could not be removed', { pageId: args.pageId, err })
    })
    throw e
  }
  emit({ type: 'page.trashed', tenantId: meta.tenant_id, pageId: args.pageId, actorId: args.userId })
}

// Restore a trash root and the rows trashed with it (by deleted_root_id). When its folder is trashed or
// gone the page goes to the space root, keeping the privacy it took from that folder (settlePageParent).
// The markers come off last, inside the transaction: a failure at any step leaves the page listed in the
// trash for a retry. Missing, non-root and unauthorized all answer 404.
export async function restorePage(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { pageId: string; userId: string },
): Promise<{ reparented: boolean }> {
  // Whoever may trash may restore.
  const canTrash = await check(fga, `user:${args.userId}`, 'trash', { type: 'page', id: args.pageId })
  if (!canTrash) throw Object.assign(new Error('not found'), { statusCode: 404 })
  const [meta] = await db.sql<[{ tenant_id: string }?]>`SELECT tenant_id FROM pages WHERE id = ${args.pageId}`
  if (!meta) throw Object.assign(new Error('not found'), { statusCode: 404 })
  const tenant = { id: meta.tenant_id, plan: await tenantPlanFor(meta.tenant_id) }
  const { reparented, outboxIds } = await db.tx(async (tx) => {
    const root = await lockPageRow(tx, args.pageId)
    if (!root || root.deleted_root_id !== args.pageId) throw Object.assign(new Error('not found'), { statusCode: 404 })
    let parentId = root.parent_id
    if (parentId) {
      const [p] = await tx<[{ deleted_at: Date | null }?]>`SELECT deleted_at FROM pages WHERE id = ${parentId}`
      if (!p || p.deleted_at) parentId = null
    }
    const reparented = parentId !== root.parent_id
    const settled = await settlePageParent(tx, fga, { tenant, pageId: args.pageId, parentId, actor: `user:${args.userId}` })
    const rows = await tx<{ id: string; published_at: Date | null }[]>`
      SELECT id, published_at FROM pages WHERE deleted_root_id = ${args.pageId}`
    await tx`
      UPDATE pages SET deleted_at = NULL, deleted_by = NULL, deleted_root_id = NULL
      WHERE deleted_root_id = ${args.pageId}
    `
    if (reparented) await tx`UPDATE pages SET parent_id = NULL WHERE id = ${args.pageId}`
    const outboxIds = [...settled.outbox]
    // Drafts are not indexed.
    for (const r of rows) {
      if (!r.published_at) continue
      outboxIds.push({ id: await enqueueOutbox(tx, { tenantId: tenant.id, pageId: r.id, operation: 'upsert' }), pageId: r.id })
    }
    // A failure aborts, or the page would leave the trash listing while still invisible.
    await removeGrants(fga, rows.flatMap((r) => TRASHED_MARKERS(r.id)))
    return { reparented, outboxIds }
  })
  for (const o of outboxIds) processOutboxAsync(driver, o.id, { tenantId: tenant.id, pageId: o.pageId, operation: 'upsert' })
  invalidatePageBadge(tenant.id, args.pageId)
  emit({ type: 'page.trash_restored', tenantId: tenant.id, pageId: args.pageId, actorId: args.userId })
  return { reparented }
}

// The plan comes from the tenant registry, which has no RLS.
async function tenantPlanFor(tenantId: string): Promise<string> {
  const [row] = await pool<[TenantPlanRow?]>`SELECT ${pool(TENANT_PLAN_COLUMNS)} FROM tenants WHERE id = ${tenantId}`
  return row ? resolveTenantPlan(row).plan : ''
}

// The per-space trash listing (root entries only). Requires space `view`. Each entry is shown only
// to callers who may restore it, so others never learn its title or that it existed.
export interface TrashEntry { id: string; title: string; deletedAt: string; deletedBy: string | null; descendants: number; canPurge: boolean }

export async function listSpaceTrash(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { spaceId: string; userId: string },
): Promise<TrashEntry[]> {
  const canView = await check(fga, `user:${args.userId}`, 'view', { type: 'space', id: args.spaceId })
  if (!canView) throw Object.assign(new Error('not found'), { statusCode: 404 })
  const rows = await db.sql<{ id: string; title: string; deleted_at: Date; deleted_by: string | null; descendants: number }[]>`
    SELECT p.id, p.title, p.deleted_at, p.deleted_by,
           (SELECT COUNT(*)::int - 1 FROM pages c WHERE c.deleted_root_id = p.id) AS descendants
    FROM pages p
    WHERE p.space_id = ${args.spaceId} AND p.deleted_root_id = p.id
    -- The id is the tiebreaker the order needs. Two pages deleted in the same instant
    -- (a subtree goes at once) have no defined order between them, so the boundary is arbitrary.
    ORDER BY p.deleted_at DESC, p.id DESC
    LIMIT 200
  `
  const out: TrashEntry[] = []
  for (const r of rows) {
    // `canPurge` only drives the UI. permanentlyDeletePage re-checks `delete`.
    if (!(await check(fga, `user:${args.userId}`, 'trash', { type: 'page', id: r.id }))) continue
    const canPurge = await check(fga, `user:${args.userId}`, 'delete', { type: 'page', id: r.id })
    out.push({ id: r.id, title: r.title, deletedAt: r.deleted_at.toISOString(), deletedBy: r.deleted_by, descendants: r.descendants, canPurge })
  }
  return out
}

export async function deletePage(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { pageId: string; userId: string },
): Promise<void> {
  const canDelete = await check(fga, `user:${args.userId}`, 'delete', { type: 'page', id: args.pageId })
  if (!canDelete) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  await physicalDeletePage(db, fga, driver, { pageId: args.pageId, actorId: args.userId })
}

// Permanent deletion (`DELETE /pages/:pageId?permanent=true`): deletes a live page directly (refused
// under 'trash_only') or purges a trash root. Checks run in this order so no answer reveals
// more than the caller may know:
//   1. `delete` on the target, else 404 regardless of state.
//   2. Missing rows and non-root trash entries: 404.
//   3. delete_mode policy: 400.
//   4. `delete` on every descendant, else 403 and nothing is deleted.
export async function permanentlyDeletePage(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { pageId: string; userId: string },
): Promise<void> {
  const notFound = () => Object.assign(new Error('not found'), { statusCode: 404 })
  if (!(await check(fga, `user:${args.userId}`, 'delete', { type: 'page', id: args.pageId }))) throw notFound()
  const [row] = await db.sql<[{ space_id: string; deleted_root_id: string | null }?]>`
    SELECT space_id, deleted_root_id FROM pages WHERE id = ${args.pageId}
  `
  if (!row) throw notFound()
  if (row.deleted_root_id !== null && row.deleted_root_id !== args.pageId) throw notFound()
  if (row.deleted_root_id === null && (await resolveDeleteMode(db, row.space_id)) === 'trash_only') {
    throw Object.assign(new Error('direct permanent deletion is disabled by policy'), { statusCode: 400, code: 'delete_mode', reason: 'delete_mode' })
  }
  for (const id of await descendantIds(db.sql, args.pageId)) {
    if (!(await check(fga, `user:${args.userId}`, 'delete', { type: 'page', id }))) {
      throw Object.assign(new Error('a page under this one cannot be deleted by you'), { statusCode: 403, code: 'delete_subtree', reason: 'delete_subtree' })
    }
  }
  await physicalDeletePage(db, fga, driver, { pageId: args.pageId, actorId: args.userId })
}

export const BULK_DELETE_CAP = 500
export interface BulkDeleteResult { results: { id: string; ok: boolean; reason?: string }[]; deleted: number; skipped: number }

// Delete a selection of pages, each through the single-page primitive and its authz check. Partial
// success: a per-item result is returned. delete_mode picks trash or permanent deletion.
export async function bulkDeletePages(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { spaceId: string; pageIds: string[]; userId: string },
): Promise<BulkDeleteResult> {
  // Without space view, the whole request is a 404. No per-item map is returned.
  if (!(await check(fga, `user:${args.userId}`, 'view', { type: 'space', id: args.spaceId }))) {
    throw Object.assign(new Error('not found'), { statusCode: 404 })
  }
  const requested = [...new Set(args.pageIds)]
  if (requested.length > BULK_DELETE_CAP) {
    throw Object.assign(new Error(`selection exceeds the ${BULK_DELETE_CAP}-page cap`), { statusCode: 400, reason: 'too_many' })
  }
  // Ids outside this space, tenant, or already trashed report 'not_found'.
  const live = requested.length
    ? (await db.sql<{ id: string }[]>`
        SELECT id FROM pages
        WHERE id = ANY(${requested}) AND space_id = ${args.spaceId} AND deleted_root_id IS NULL
      `).map((r) => r.id)
    : []
  const liveSet = new Set(live)
  const mode = live.length ? await resolveDeleteMode(db, args.spaceId) : 'both'
  const del = (pageId: string) =>
    mode === 'direct_only'
      ? permanentlyDeletePage(db, fga, driver, { pageId, userId: args.userId })
      : trashPage(db, fga, driver, { pageId, userId: args.userId })

  const results: { id: string; ok: boolean; reason?: string }[] = []
  for (const id of requested) {
    if (!liveSet.has(id)) { results.push({ id, ok: false, reason: 'not_found' }); continue }
    try {
      await del(id)
      results.push({ id, ok: true })
    } catch (e) {
      // 403 maps to 'not_found': the SELECT above is tenant-scoped but not view-scoped, so a page the
      // caller cannot see reaches here, and a distinct reason would reveal it exists. 400 is a policy
      // skip. One failure never aborts the batch.
      const status = (e as { statusCode?: number })?.statusCode
      const reason = status === 404 || status === 403 ? 'not_found' : status === 400 ? ((e as { reason?: string }).reason ?? 'policy') : 'error'
      results.push({ id, ok: false, reason })
    }
  }
  const deleted = results.filter((r) => r.ok).length
  return { results, deleted, skipped: results.length - deleted }
}

export const BULK_PUBLISH_CAP = 500
export interface BulkPublishResult { results: { id: string; ok: boolean; reason?: string }[]; published: number; skipped: number; mentionsNotNotified: number }

// Publish a selection of pages, each through publishPage and its checks. Partial success, like bulk
// delete. `flush` drains each page's live draft first (best-effort).
export async function bulkPublishPages(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  storage: StorageDriver,
  args: { spaceId: string; pageIds: string[]; userId: string; plan: string; flush?: (pageId: string) => Promise<void>; valkey?: IORedis },
): Promise<BulkPublishResult> {
  // Without space view, 404 for the whole request.
  if (!(await check(fga, `user:${args.userId}`, 'view', { type: 'space', id: args.spaceId }))) {
    throw Object.assign(new Error('not found'), { statusCode: 404 })
  }
  const requested = [...new Set(args.pageIds)]
  if (requested.length > BULK_PUBLISH_CAP) {
    throw Object.assign(new Error(`selection exceeds the ${BULK_PUBLISH_CAP}-page cap`), { statusCode: 400, reason: 'too_many' })
  }
  // Ids outside this space, tenant, or trashed report 'not_found'.
  const live = requested.length
    ? (await db.sql<{ id: string }[]>`
        SELECT id FROM pages
        WHERE id = ANY(${requested}) AND space_id = ${args.spaceId} AND deleted_root_id IS NULL
      `).map((r) => r.id)
    : []
  const liveSet = new Set(live)

  const results: { id: string; ok: boolean; reason?: string }[] = []
  let mentionsNotNotified = 0
  for (const id of requested) {
    if (!liveSet.has(id)) { results.push({ id, ok: false, reason: 'not_found' }); continue }
    try {
      await args.flush?.(id)
      const r = await publishPage(db, fga, driver, storage, { pageId: id, subject: `user:${args.userId}`, createdBy: `user:${args.userId}`, plan: args.plan, ...(args.valkey ? { mentions: { valkey: args.valkey } } : {}) })
      mentionsNotNotified += r.mentionsNotNotified
      results.push({ id, ok: true })
    } catch (e) {
      // 403 maps to 'not_found' as in bulk delete. 422 is the abuse filter's static reason.
      const status = (e as { statusCode?: number })?.statusCode
      const reason = status === 404 || status === 403 ? 'not_found'
        : status === 422 ? ((e as { reason?: string }).reason ?? 'abuse')
        : status === 400 ? ((e as { reason?: string }).reason ?? 'policy')
        : status === 402 && (e as { code?: string }).code === 'storage_quota' ? 'storage_quota' : 'error'
      results.push({ id, ok: false, reason })
    }
  }
  const published = results.filter((r) => r.ok).length
  return { results, published, skipped: results.length - published, mentionsNotNotified }
}

// Make a selection private or clear private, each through the single-page primitive so there is no
// second authorizer.
export const BULK_VISIBILITY_CAP = 500
// A page already in the requested state is `ok` with `noop: true` and counted in `unchanged` (never in
// `skipped`).
export interface BulkVisibilityResult {
  results: { id: string; ok: boolean; noop?: boolean; reason?: string }[]
  changed: number
  unchanged: number
  skipped: number
}

export async function bulkSetPageVisibility(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { spaceId: string; pageIds: string[]; makePrivate: boolean; tenantId: string; userId: string; plan?: string },
): Promise<BulkVisibilityResult> {
  // Without space view, 404 for the whole request.
  if (!(await check(fga, `user:${args.userId}`, 'view', { type: 'space', id: args.spaceId }))) {
    throw Object.assign(new Error('not found'), { statusCode: 404 })
  }
  const requested = [...new Set(args.pageIds)]
  if (requested.length > BULK_VISIBILITY_CAP) {
    throw Object.assign(new Error(`selection exceeds the ${BULK_VISIBILITY_CAP}-page cap`), { statusCode: 400, reason: 'too_many' })
  }
  const live = requested.length
    ? (await db.sql<{ id: string }[]>`
        SELECT id FROM pages
        WHERE id = ANY(${requested}) AND space_id = ${args.spaceId} AND deleted_root_id IS NULL
      `).map((r) => r.id)
    : []
  const liveSet = new Set(live)

  // Pages with their own private marker (not inherited privacy, since writing an own marker still
  // changes something). A read fault only affects the `changed` count.
  const liveIds = [...liveSet]
  const privateFlags = await Promise.all(liveIds.map((id) => readPagePrivate(fga, id).catch(() => false)))
  const alreadyPrivate = new Set(liveIds.filter((_, i) => privateFlags[i]))

  const results: { id: string; ok: boolean; noop?: boolean; reason?: string }[] = []
  for (const id of requested) {
    if (!liveSet.has(id)) { results.push({ id, ok: false, reason: 'not_found' }); continue }
    // Still run the primitive for no-ops so its `share` check decides. Skipping it would reveal the
    // page's state to someone who may not touch it.
    const noop = alreadyPrivate.has(id) === args.makePrivate
    try {
      const call = args.makePrivate ? setPagePrivate : unsetPagePrivate
      await call(db, fga, driver, { pageId: id, tenantId: args.tenantId, userId: args.userId, plan: args.plan })
      results.push(noop ? { id, ok: true, noop: true } : { id, ok: true })
    } catch (e) {
      // 403 maps to 'not_found' as in bulk delete.
      const status = (e as { statusCode?: number })?.statusCode
      const reason = status === 404 || status === 403 ? 'not_found'
        : status === 400 ? ((e as { reason?: string }).reason ?? 'policy') : 'error'
      results.push({ id, ok: false, reason })
    }
  }
  const ok = results.filter((r) => r.ok)
  const unchanged = ok.filter((r) => r.noop).length
  return { results, changed: ok.length - unchanged, unchanged, skipped: results.length - ok.length }
}

// Move a selection into another space, each through movePage. Bulk moves additionally require
// `manage` on the destination space (movePage only asks for `edit`), checked once up front.
export const BULK_MOVE_CAP = 500
// `movedWithAncestor`: the page moved as part of a selected ancestor's subtree.
export interface BulkMoveResult {
  results: { id: string; ok: boolean; reason?: string; movedWithAncestor?: boolean }[]
  moved: number
  skipped: number
}

export async function bulkMovePages(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { spaceId: string; targetSpaceId: string; pageIds: string[]; userId: string },
): Promise<BulkMoveResult> {
  if (!(await check(fga, `user:${args.userId}`, 'view', { type: 'space', id: args.spaceId }))) {
    throw Object.assign(new Error('not found'), { statusCode: 404 })
  }
  if (args.targetSpaceId === args.spaceId) {
    throw Object.assign(new Error('the destination is the current space'), { statusCode: 400, reason: 'same_space' })
  }
  // The FGA store is shared across tenants, so check the destination exists under this tenant's RLS
  // first. Another tenant's space would pass the relation check.
  const [destRow] = await db.sql<{ id: string }[]>`SELECT id FROM spaces WHERE id = ${args.targetSpaceId}`
  // 404, so the destination's existence is not revealed.
  if (!destRow || !(await check(fga, `user:${args.userId}`, 'manage', { type: 'space', id: args.targetSpaceId }))) {
    throw Object.assign(new Error('not found'), { statusCode: 404 })
  }
  const requested = [...new Set(args.pageIds)]
  if (requested.length > BULK_MOVE_CAP) {
    throw Object.assign(new Error(`selection exceeds the ${BULK_MOVE_CAP}-page cap`), { statusCode: 400, reason: 'too_many' })
  }
  const live = requested.length
    ? (await db.sql<{ id: string }[]>`
        SELECT id FROM pages
        WHERE id = ANY(${requested}) AND space_id = ${args.spaceId} AND deleted_root_id IS NULL
      `).map((r) => r.id)
    : []
  const liveSet = new Set(live)

  // Read parents for the whole space. With P > M > C and only P and C selected, the walk must pass
  // through M to see that C travels with P.
  const spaceRows = await db.sql<{ id: string; parent_id: string | null }[]>`
    SELECT id, parent_id FROM pages WHERE space_id = ${args.spaceId} AND deleted_root_id IS NULL
  `
  const parentOf = new Map(spaceRows.map((r) => [r.id, r.parent_id]))

  // A page with a selected ancestor travels with it. Moving it separately to the destination root
  // would flatten the hierarchy.
  const nearestSelectedAncestor = (id: string): string | null => {
    const seen = new Set<string>()
    let cur = parentOf.get(id) ?? null
    while (cur && !seen.has(cur)) {
      if (liveSet.has(cur)) return cur
      seen.add(cur)
      cur = parentOf.get(cur) ?? null
    }
    return null
  }
  const depthOf = (id: string): number => {
    const seen = new Set<string>()
    let d = 0
    let cur = parentOf.get(id) ?? null
    while (cur && !seen.has(cur)) { d++; seen.add(cur); cur = parentOf.get(cur) ?? null }
    return d
  }

  // The space home cannot leave its space. movePage alone would allow a root-level move and leave
  // `spaces.home_page_id` pointing elsewhere. The overview list shows the home, so select-all hits it.
  const [srcHome] = await db.sql<{ home_page_id: string | null }[]>`SELECT home_page_id FROM spaces WHERE id = ${args.spaceId}`
  const homePageId = srcHome?.home_page_id ?? null

  // Ancestors first, so a descendant's result depends on whether its ancestor moved. Results are
  // reported in the original order.
  const byId = new Map<string, { id: string; ok: boolean; reason?: string; movedWithAncestor?: boolean }>()
  const arrived = new Set<string>()
  const ordered = [...requested].sort((a, b) => depthOf(a) - depthOf(b))

  for (const id of ordered) {
    if (!liveSet.has(id)) { byId.set(id, { id, ok: false, reason: 'not_found' }); continue }
    if (id === homePageId) { byId.set(id, { id, ok: false, reason: 'space_home' }); continue }
    const anc = nearestSelectedAncestor(id)
    if (anc) {
      // A descendant arrived only if its ancestor did.
      if (arrived.has(anc)) { arrived.add(id); byId.set(id, { id, ok: true, movedWithAncestor: true }) }
      else byId.set(id, { id, ok: false, reason: byId.get(anc)?.reason ?? 'not_found' })
      continue
    }
    try {
      // To the destination root. The subtree follows.
      await movePage(db, fga, driver, { pageId: id, userId: args.userId, parentId: null, afterId: null, spaceId: args.targetSpaceId })
      arrived.add(id)
      byId.set(id, { id, ok: true })
    } catch (e) {
      // 403 maps to 'not_found' as in the other bulk operations, and 400 keeps its static reason.
      const status = (e as { statusCode?: number })?.statusCode
      const reason = status === 404 || status === 403 ? 'not_found'
        : status === 400 ? ((e as { reason?: string }).reason ?? 'policy') : 'error'
      byId.set(id, { id, ok: false, reason })
    }
  }
  const results = requested.map((id) => byId.get(id)!)

  // `moved` excludes pages carried by an ancestor.
  const ok = results.filter((r) => r.ok)
  const moved = ok.filter((r) => !r.movedWithAncestor).length
  return { results, moved, skipped: results.length - ok.length }
}

// The row half of a physical page delete, inside the caller's transaction (account erasure uses it
// too). No authorization: callers authorize, delete the FGA tuples, and fire the returned outbox
// entries after commit. `ids` must be a whole subtree.
export async function deletePageRowsInTx(
  tx: Sql,
  args: { tenantId: string; ids: string[] },
): Promise<{ id: string; pageId: string }[]> {
  const { tenantId, ids } = args
  const outboxIds: { id: string; pageId: string }[] = []
  if (ids.length === 0) return outboxIds
  for (const id of ids) {
    outboxIds.push({ id: await enqueueOutbox(tx, { tenantId, pageId: id, operation: 'delete' }), pageId: id })
  }
  // Pins, watches and role assignments: cleanup only, since display and FGA checks ignore orphans.
  await deletePinsForResources(tx, ids)
  await sweepWatchesForResources(tx, ids)
  await tx`DELETE FROM role_assignments WHERE resource_type = 'page' AND resource_id = ANY(${ids})`
  // Enqueue a storage purge for every attachment row deleted, whatever its status.
  const purgedAttachments = await tx<{ tenant_id: string; s3_key: string }[]>`
    DELETE FROM attachments WHERE page_id = ANY(${ids}) RETURNING tenant_id, s3_key
  `
  for (const a of purgedAttachments) {
    await enqueueStoragePurge(tx, { tenantId: a.tenant_id, kind: 'attachment', s3Key: a.s3_key })
  }
  // Delete page-keyed rows explicitly: namespace-isolated tenants have no foreign keys to cascade.
  // permanent-delete.test.ts fails when a table referencing `pages` is missing here.
  const purgedRevisions = await tx<{ tenant_id: string; ydoc_key: string | null }[]>`
    DELETE FROM revisions WHERE page_id = ANY(${ids}) RETURNING tenant_id, ydoc_key
  `
  const revisionKeys = new Set<string>()
  for (const r of purgedRevisions) {
    if (r.ydoc_key === null || revisionKeys.has(r.ydoc_key)) continue
    revisionKeys.add(r.ydoc_key)
    await enqueueStoragePurge(tx, { tenantId: r.tenant_id, kind: 'revision_body', s3Key: r.ydoc_key })
  }
  await tx`DELETE FROM comments WHERE thread_id IN (SELECT id FROM comment_threads WHERE page_id = ANY(${ids}))`
  await tx`DELETE FROM comment_threads WHERE page_id = ANY(${ids})`
  // Outgoing links only: an incoming link (`to_page_id`) is dangling by design and stays.
  await tx`DELETE FROM page_links WHERE from_page_id = ANY(${ids})`
  await tx`DELETE FROM page_tags WHERE page_id = ANY(${ids})`
  await tx`DELETE FROM checkbox_events WHERE page_id = ANY(${ids})`
  await tx`DELETE FROM orphan_claims WHERE page_id = ANY(${ids})`
  await tx`DELETE FROM auto_watch_marks WHERE page_id = ANY(${ids})`
  await tx`DELETE FROM mention_notices WHERE page_id = ANY(${ids})`
  await tx`DELETE FROM page_embeddings WHERE page_id = ANY(${ids})`
  // The caller sweeps the links' FGA tuples.
  await tx`DELETE FROM share_links WHERE resource_type = 'page' AND resource_id = ANY(${ids})`
  // ON DELETE SET NULL, done explicitly.
  await tx`UPDATE spaces SET home_page_id = NULL WHERE home_page_id = ANY(${ids})`
  // The whole subtree: `ns_<tenant>` tables have no foreign keys (`LIKE ... INCLUDING ALL` does not
  // copy them), so deleting only the root would leave descendants behind.
  await tx`DELETE FROM pages WHERE id = ANY(${ids})`
  return outboxIds
}

// Physical delete without authorization. Callers authorize (the retention sweep runs as the
// system). Never routed directly.
async function physicalDeletePage(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { pageId: string; actorId: string },
): Promise<void> {
  const [meta] = await db.sql<[{ tenant_id: string }]>`SELECT tenant_id FROM pages WHERE id = ${args.pageId}`
  const tenantId = meta?.tenant_id ?? ''

  // Sweep FGA tuples for the whole subtree first. If that fails the rows are untouched and the
  // operation can be retried.
  const ids = [args.pageId, ...(await descendantIds(db.sql, args.pageId))]
  // Read deliverability before the tuples go. Afterwards the webhook drain could only retry until
  // the event is dropped.
  const wasDeliverable = (await pageEventDisposition(fga, { pageId: args.pageId })) === 'deliver'
  // Every physical delete is audited in-tx for entitled tenants.
  const tenant = { id: tenantId, plan: await tenantPlanFor(tenantId) }
  const auditActor = args.actorId.includes(':') ? args.actorId : `user:${args.actorId}`
  // A page outside the subtree may still take its privacy from a tuple into it.
  await rescuePagesPointingInto(db, fga, driver, { tenant, doomedIds: ids, actor: auditActor })
  for (const id of ids) await deleteObjectTuples(fga, `page:${id}`)

  let outboxIds: { id: string; pageId: string }[] = []
  await db.tx(async (tx) => {
    await auditIfEntitled(tx, tenant, { actor: auditActor, action: 'page.purged', target: `page:${args.pageId}` })
    outboxIds = await deletePageRowsInTx(tx, { tenantId, ids })
  })
  for (const o of outboxIds) processOutboxAsync(driver, o.id, { tenantId, pageId: o.pageId, operation: 'delete' })
  emit({ type: 'page.deleted', tenantId, pageId: args.pageId, actorId: args.actorId, pageWasDeliverable: wasDeliverable })
}

// Purge trash entries older than TRASH_RETENTION_DAYS across all tenants, each under its own
// TenantDb. The trashing user was authorized at trash time, so there is no re-check.
//
// Also repairs crashes between trashPage's marker write and its stamp: any page with a `trashed`
// marker but no deleted_at is stamped as its own trash root.
export async function sweepExpiredTrash(fga: OpenFgaClient, driver: SearchDriver): Promise<number> {
  // All `trashed` markers, read once. The store spans tenants.
  const marked = (await readUserTuplesByType(fga, 'user:*', 'page:', 'trashed'))
    .map((t) => t.object.slice('page:'.length))
  const tenants = await listActiveTenantIds(pool)
  let purged = 0
  for (const { id: tenantId } of tenants) {
    const tenant = await registry.findById(tenantId)
    if (!tenant) continue
    let db: TenantDb | null = null
    try {
      db = await acquireTenantDb(tenant)
      if (marked.length > 0) {
        const orphans = (await db.sql<{ id: string }[]>`
          SELECT id FROM pages WHERE id = ANY(${marked}) AND deleted_at IS NULL
        `).map((r) => r.id)
        for (const id of orphans) {
          const outboxIds: string[] = []
          await db.tx(async (tx) => {
            await tx`
              UPDATE pages SET deleted_at = now(), deleted_by = 'system:trash-reconcile', deleted_root_id = ${id}
              WHERE id = ${id} AND deleted_at IS NULL
            `
            outboxIds.push(await enqueueOutbox(tx, { tenantId, pageId: id, operation: 'delete' }))
          })
          for (const o of outboxIds) processOutboxAsync(driver, o, { tenantId, pageId: id, operation: 'delete' })
        }
      }
      // Roots only, since physicalDeletePage takes their subtrees.
      const roots = await db.sql<{ id: string }[]>`
        SELECT id FROM pages
        WHERE deleted_root_id = id AND deleted_at < now() - make_interval(days => ${TRASH_RETENTION_DAYS})
      `
      for (const r of roots) {
        await physicalDeletePage(db, fga, driver, { pageId: r.id, actorId: 'system:trash-retention' })
        purged++
      }
    } catch {
      // Retry on the next sweep.
    } finally {
      await db?.release().catch(() => {})
    }
  }
  return purged
}

// Start the retention sweep (server entry only). Safe to run on several instances: a concurrent
// double purge is a harmless no-op.
export function startTrashRetentionWorker(fga: OpenFgaClient, driver: SearchDriver, intervalMs = 60 * 60 * 1000): () => void {
  let running = false
  const timer = setInterval(async () => {
    if (running) return
    running = true
    try {
      // Run in an explicit system scope. Running with no scope would be indistinguishable from a
      // request path that forgot to set one.
      await runInAuthzScope(SYSTEM_SCOPE, () => sweepExpiredTrash(fga, driver))
    } catch (err) {
      captureError(err, { worker: 'trash-retention' })
      /* next tick retries */
    } finally {
      running = false
    }
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

// The request principal (member or guest) for a page action: FGA subject, attribution id, and for
// guests the time context for link expiry. Each route's FGA check decides what the principal may do.
export function principalForPage(req: FastifyRequest, pageId: string): { subject: string; createdBy: string; context?: { current_time: string } } {
  if (req.user) {
    return { subject: `user:${req.user.sub}`, createdBy: `user:${req.user.sub}` }
  }
  if (req.guest) {
    // No binding to the link's own page id: a folder link covers its subtree through the model, and
    // FGA decides the rest.
    return {
      subject: `share_link:${req.guest.shareLinkId}`,
      // The pseudonymous id from the verified token, absent in older tokens. Never used for authz.
      createdBy: req.guest.anonId ?? `guest:${req.guest.shareLinkId}`,
      context: { current_time: new Date().toISOString() },
    }
  }
  throw Object.assign(new Error('unauthorized'), { statusCode: 401 })
}

// The subject for a batch request not tied to one page (link status). The per-id view check is the
// only gate.
export function batchPrincipal(req: FastifyRequest): { subject: string; context?: { current_time: string } } {
  if (req.user) return { subject: `user:${req.user.sub}` }
  if (req.guest) return { subject: `share_link:${req.guest.shareLinkId}`, context: { current_time: new Date().toISOString() } }
  throw Object.assign(new Error('unauthorized'), { statusCode: 401 })
}

// Which of a client-supplied id list the viewer can view (for marking dead internal links). FGA
// only, no DB lookup, so missing, deleted and hidden pages look identical.
export const MAX_LINK_STATUS_IDS = 256

// Backlinks: pages whose published content links to `/p/<id>` or embeds the page. SQL LIKE only
// prefilters, and each candidate is regex-confirmed and view-checked. `depth` nests `:::children`
// results, where absent means 0.
export interface Backlink { id: string; title: string; depth?: number; icon?: string } // icon only when the page has one

// Reverse-lookup lists over-fetch and then view-filter in rank order, so hidden rows do not leave
// the list short of QUERY_DISPLAY_N visible results.
const QUERY_DISPLAY_N = 200
const QUERY_OVER_FETCH = 600

export async function getBacklinks(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageId: string; subject: string; context?: { current_time: string } },
): Promise<Backlink[]> {
  // The target is caller-supplied (the `:::backlinks` macro can name any id), so check it too.
  if (!(await check(fga, args.subject, 'view', { type: 'page', id: args.pageId }, args.context))) {
    throw Object.assign(new Error('not found'), { statusCode: 404 })
  }
  // A `/p/<id>` link or the id alone on a line (an embed body), bounded so `ab` does not match `abc`.
  const idRe = args.pageId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const refRe = new RegExp(`/p/${idRe}(?![\\w-])|(^|\\n)\\s*${idRe}\\s*(\\n|$)`)
  const rows = await db.sql<{ id: string; title: string; icon: string | null; published_md: string }[]>`
    SELECT id, title, icon, published_md FROM pages
    WHERE id <> ${args.pageId}
      AND published_at IS NOT NULL
      AND deleted_at IS NULL
      AND published_md IS NOT NULL
      AND published_md LIKE ${'%' + args.pageId + '%'}
    ORDER BY updated_at DESC, id DESC
    LIMIT ${QUERY_OVER_FETCH}
  `
  // One batched check for all candidates. Rank order is preserved by filtering `candidates`.
  const candidates = rows.filter((r) => refRe.test(r.published_md))
  const viewable = await filterAuthorized(
    fga, args.subject, 'view', candidates.map((r) => r.id), args.context, 'page', 4,
  )
  return candidates.filter((r) => viewable.has(r.id)).slice(0, QUERY_DISPLAY_N)
    .map((r) => ({ id: r.id, title: r.title, ...(r.icon ? { icon: r.icon } : {}) }))
}

// The internal-link edge index (page_links), derived from published content. It backs Related pages
// and the graph view, and every read view-filters both endpoints.
export type PageLinkType = 'link' | 'embed'
export interface PageLinkEdge { toId: string; type: PageLinkType }

// Bounded so `/p/<uuid>#frag` matches but a longer token does not.
const PAGE_UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const LINK_REF_RE = new RegExp(`/p/(${PAGE_UUID})(?![0-9a-f-])`, 'gi')
// A `:::embed-page` block whose body line is the target id.
const EMBED_REF_RE = new RegExp(`:::embed-page[^\\n]*\\n\\s*(${PAGE_UUID})\\s*(?:\\n|$)`, 'gi')

// Distinct `/p/<id>` links and `:::embed-page` targets in `md`, excluding self-references.
// Title-match auto-links exist only at render time.
export function extractPageLinks(md: string, selfId: string): PageLinkEdge[] {
  const edges = new Map<string, PageLinkEdge>()
  const add = (toId: string, type: PageLinkType) => {
    const id = toId.toLowerCase()
    if (id && id !== selfId.toLowerCase()) edges.set(`${id}\x00${type}`, { toId: id, type })
  }
  for (const m of md.matchAll(LINK_REF_RE)) add(m[1], 'link')
  for (const m of md.matchAll(EMBED_REF_RE)) add(m[1], 'embed')
  return [...edges.values()]
}

// Replace a page's outbound edges, inside the publish tx. `md === null` clears them.
export async function syncPageLinks(tx: Sql, tenantId: string, fromPageId: string, md: string | null): Promise<void> {
  await tx`DELETE FROM page_links WHERE from_page_id = ${fromPageId}`
  const edges = md ? extractPageLinks(md, fromPageId) : []
  for (const e of edges) {
    await tx`
      INSERT INTO page_links (tenant_id, from_page_id, to_page_id, type)
      VALUES (${tenantId}, ${fromPageId}, ${e.toId}, ${e.type})
      ON CONFLICT DO NOTHING
    `
  }
}

// ── frontmatter tags ─────────────────────────────────────────────────────────

// Tags come from the leading YAML frontmatter (`tags:` as an inline array, dash list or scalar),
// parsed with a minimal subset to avoid a YAML dependency. `tag` is the lowercased key, `display`
// the first-seen casing. Unparseable input yields no tags.
export interface PageTag { tag: string; display: string }

const TAG_MAX_LEN = 100
export const TAGS_MAX_COUNT = 50

function cleanTag(raw: string): string {
  let s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim()
  return s.slice(0, TAG_MAX_LEN)
}

export function extractFrontmatterTags(md: string): PageTag[] {
  const fm = parseFrontmatterBlock(md)
  if (!fm) return []
  const lines = fm.inner.split('\n')
  const raw: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = /^tags[ \t]*:[ \t]*(.*)$/.exec(lines[i]!)
    if (!m) continue
    const rest = m[1]!.trim()
    if (rest.startsWith('[')) {
      // inline array, tolerating a missing `]` (take the rest of the line)
      const inner = rest.endsWith(']') ? rest.slice(1, -1) : rest.slice(1)
      raw.push(...inner.split(','))
    } else if (rest === '') {
      // dash list on the following lines
      for (let j = i + 1; j < lines.length; j++) {
        const dm = /^[ \t]*-[ \t]+(.*)$/.exec(lines[j]!)
        if (!dm) break
        raw.push(dm[1]!)
      }
    } else {
      raw.push(rest) // single scalar
    }
    break // first `tags:` wins
  }
  const out: PageTag[] = []
  const seen = new Set<string>()
  for (const r of raw) {
    const display = cleanTag(r)
    if (!display) continue
    const tag = display.toLowerCase()
    if (seen.has(tag)) continue
    seen.add(tag)
    out.push({ tag, display })
    if (out.length >= TAGS_MAX_COUNT) break
  }
  return out
}

// Replace a page's tag rows, inside the publish tx. Readers view-check each page.
export async function syncPageTags(tx: Sql, tenantId: string, pageId: string, md: string | null): Promise<void> {
  await tx`DELETE FROM page_tags WHERE page_id = ${pageId}`
  const tags = md ? extractFrontmatterTags(md) : []
  for (const t of tags) {
    await tx`
      INSERT INTO page_tags (tenant_id, page_id, tag, display)
      VALUES (${tenantId}, ${pageId}, ${t.tag}, ${t.display})
      ON CONFLICT DO NOTHING
    `
  }
}

// Two-hop related pages: other pages linking to the same pages P links to, grouped by the shared
// link. Both endpoints are view-filtered before counting, grouping or ranking, so no count leaks.
export interface RelatedGroup { intermediate: { id: string; title: string }; pages: { id: string; title: string }[] }
export interface RelatedResult { groups: RelatedGroup[]; truncated: boolean }

const RELATED_OVER_FETCH = 600
const RELATED_DISPLAY_GROUPS = 20
const RELATED_PER_GROUP = 12

export async function getRelatedPages(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageId: string; subject: string; context?: { current_time: string } },
): Promise<RelatedResult> {
  if (!(await check(fga, args.subject, 'view', { type: 'page', id: args.pageId }, args.context))) {
    throw Object.assign(new Error('not found'), { statusCode: 404 })
  }
  // Over-fetched so filtering still fills the display caps.
  const rows = await db.sql<{ mid: string; mid_title: string; related: string; related_title: string }[]>`
    WITH mids AS (SELECT DISTINCT to_page_id AS mid FROM page_links WHERE from_page_id = ${args.pageId})
    SELECT pl.to_page_id AS mid, mp.title AS mid_title, pl.from_page_id AS related, rp.title AS related_title
    FROM page_links pl
    JOIN mids ON mids.mid = pl.to_page_id
    JOIN pages mp ON mp.id = pl.to_page_id AND mp.deleted_at IS NULL
    JOIN pages rp ON rp.id = pl.from_page_id AND rp.deleted_at IS NULL
    WHERE pl.from_page_id <> ${args.pageId}
    ORDER BY rp.updated_at DESC, pl.from_page_id DESC, pl.to_page_id DESC
    LIMIT ${RELATED_OVER_FETCH}
  `
  if (rows.length === 0) return { groups: [], truncated: false }
  const nodeIds = [...new Set(rows.flatMap((r) => [r.mid, r.related]))]
  const viewable = await filterAuthorized(fga, args.subject, 'view', nodeIds, args.context)
  const edges = rows.filter((r) => viewable.has(r.mid) && viewable.has(r.related))
  if (edges.length === 0) return { groups: [], truncated: false }
  // Rank by the number of shared intermediates.
  const sharedCount = new Map<string, number>()
  for (const e of edges) sharedCount.set(e.related, (sharedCount.get(e.related) ?? 0) + 1)
  const byMid = new Map<string, { title: string; pages: Map<string, string> }>()
  for (const e of edges) {
    let g = byMid.get(e.mid)
    if (!g) { g = { title: e.mid_title, pages: new Map() }; byMid.set(e.mid, g) }
    if (!g.pages.has(e.related)) g.pages.set(e.related, e.related_title)
  }
  const groupsAll = [...byMid.entries()].map(([mid, g]) => ({
    intermediate: { id: mid, title: g.title },
    pages: [...g.pages.entries()]
      .map(([id, title]) => ({ id, title }))
      .sort((a, b) => sharedCount.get(b.id)! - sharedCount.get(a.id)!)
      .slice(0, RELATED_PER_GROUP),
  }))
  groupsAll.sort((a, b) => b.pages.length - a.pages.length)
  const groups = groupsAll.slice(0, RELATED_DISPLAY_GROUPS)
  return { groups, truncated: groupsAll.length > groups.length }
}

// The local link graph around one page. An edge is returned only when the caller can view both
// endpoints, so unviewable pages are absent entirely. The node cap applies after filtering and
// overflow is reported in hiddenCount. Nodes carry spaceId but never a space name. Names come
// only from the view-filtered GET /spaces.
export interface LocalGraphNode { id: string; title: string; spaceId: string }
export interface LocalGraphEdge { from: string; to: string; type: PageLinkType }
export interface LocalGraphResult { center: string; nodes: LocalGraphNode[]; edges: LocalGraphEdge[]; hiddenCount: number }

// hiddenCount covers only nodes dropped by the cap (candidates cut by the over-fetch LIMIT are uncounted), so a
// dense wiki at depth 3 shows a recency-biased sample.
const GRAPH_OVER_FETCH = { 1: 800, 2: 800, 3: 1600 } as const
const GRAPH_NODE_CAP = { 1: 30, 2: 120, 3: 250 } as const
export type GraphDepth = 1 | 2 | 3

export async function getLocalGraph(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageId: string; depth: GraphDepth; subject: string; context?: { current_time: string } },
): Promise<LocalGraphResult> {
  if (!(await check(fga, args.subject, 'view', { type: 'page', id: args.pageId }, args.context))) {
    throw Object.assign(new Error('not found'), { statusCode: 404 })
  }
  // Candidate edges, one bounded frontier per hop (not a recursive CTE). Joining pages on both ends
  // drops dangling targets.
  type Row = { from_id: string; to_id: string; type: PageLinkType; from_title: string; to_title: string; from_space: string; to_space: string }
  const overFetch = GRAPH_OVER_FETCH[args.depth]
  const rows = args.depth === 1
    ? await db.sql<Row[]>`
        SELECT pl.from_page_id AS from_id, pl.to_page_id AS to_id, pl.type,
               fp.title AS from_title, tp.title AS to_title, fp.space_id AS from_space, tp.space_id AS to_space
        FROM page_links pl
        JOIN pages fp ON fp.id = pl.from_page_id AND fp.deleted_at IS NULL
        JOIN pages tp ON tp.id = pl.to_page_id AND tp.deleted_at IS NULL
        WHERE pl.from_page_id = ${args.pageId} OR pl.to_page_id = ${args.pageId}
        ORDER BY GREATEST(fp.updated_at, tp.updated_at) DESC
        LIMIT ${overFetch}
      `
    : args.depth === 2
    ? await db.sql<Row[]>`
        WITH n1 AS (
          SELECT DISTINCT CASE WHEN pl.from_page_id = ${args.pageId} THEN pl.to_page_id ELSE pl.from_page_id END AS id
          FROM page_links pl
          WHERE pl.from_page_id = ${args.pageId} OR pl.to_page_id = ${args.pageId}
        )
        SELECT pl.from_page_id AS from_id, pl.to_page_id AS to_id, pl.type,
               fp.title AS from_title, tp.title AS to_title, fp.space_id AS from_space, tp.space_id AS to_space
        FROM page_links pl
        JOIN pages fp ON fp.id = pl.from_page_id AND fp.deleted_at IS NULL
        JOIN pages tp ON tp.id = pl.to_page_id AND tp.deleted_at IS NULL
        WHERE pl.from_page_id = ${args.pageId} OR pl.to_page_id = ${args.pageId}
           OR pl.from_page_id IN (SELECT id FROM n1) OR pl.to_page_id IN (SELECT id FROM n1)
        ORDER BY GREATEST(fp.updated_at, tp.updated_at) DESC
        LIMIT ${overFetch}
      `
    : await db.sql<Row[]>`
        WITH n1 AS (
          SELECT DISTINCT CASE WHEN pl.from_page_id = ${args.pageId} THEN pl.to_page_id ELSE pl.from_page_id END AS id
          FROM page_links pl
          WHERE pl.from_page_id = ${args.pageId} OR pl.to_page_id = ${args.pageId}
        ), n2 AS (
          SELECT DISTINCT CASE WHEN pl.from_page_id IN (SELECT id FROM n1) THEN pl.to_page_id ELSE pl.from_page_id END AS id
          FROM page_links pl
          WHERE pl.from_page_id IN (SELECT id FROM n1) OR pl.to_page_id IN (SELECT id FROM n1)
        )
        SELECT pl.from_page_id AS from_id, pl.to_page_id AS to_id, pl.type,
               fp.title AS from_title, tp.title AS to_title, fp.space_id AS from_space, tp.space_id AS to_space
        FROM page_links pl
        JOIN pages fp ON fp.id = pl.from_page_id AND fp.deleted_at IS NULL
        JOIN pages tp ON tp.id = pl.to_page_id AND tp.deleted_at IS NULL
        WHERE pl.from_page_id = ${args.pageId} OR pl.to_page_id = ${args.pageId}
           OR pl.from_page_id IN (SELECT id FROM n1) OR pl.to_page_id IN (SELECT id FROM n1)
           OR pl.from_page_id IN (SELECT id FROM n2) OR pl.to_page_id IN (SELECT id FROM n2)
        ORDER BY GREATEST(fp.updated_at, tp.updated_at) DESC
        LIMIT ${overFetch}
      `
  const nodeIds = [...new Set([args.pageId, ...rows.flatMap((r) => [r.from_id, r.to_id])])]
  const viewable = await filterAuthorized(fga, args.subject, 'view', nodeIds, args.context)
  const edges: LocalGraphEdge[] = []
  const titles = new Map<string, string>()
  const spaces = new Map<string, string>()
  const seen = new Set<string>()
  for (const r of rows) {
    if (!viewable.has(r.from_id) || !viewable.has(r.to_id)) continue
    const key = `${r.from_id} ${r.to_id} ${r.type}`
    if (seen.has(key)) continue
    seen.add(key)
    edges.push({ from: r.from_id, to: r.to_id, type: r.type })
    titles.set(r.from_id, r.from_title)
    titles.set(r.to_id, r.to_title)
    spaces.set(r.from_id, r.from_space)
    spaces.set(r.to_id, r.to_space)
  }
  // The center is always a node, even when isolated.
  if (!titles.has(args.pageId)) {
    const [row] = await db.sql<{ title: string; space_id: string }[]>`SELECT title, space_id FROM pages WHERE id = ${args.pageId}`
    titles.set(args.pageId, row?.title ?? '')
    spaces.set(args.pageId, row?.space_id ?? '')
  }
  // Keep the center and the highest-degree nodes, and drop edges to dropped nodes.
  const cap = GRAPH_NODE_CAP[args.depth]
  const degree = new Map<string, number>()
  for (const e of edges) {
    degree.set(e.from, (degree.get(e.from) ?? 0) + 1)
    degree.set(e.to, (degree.get(e.to) ?? 0) + 1)
  }
  const others = [...titles.keys()].filter((id) => id !== args.pageId)
  others.sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0))
  const kept = new Set([args.pageId, ...others.slice(0, cap - 1)])
  const nodes: LocalGraphNode[] = [...kept].map((id) => ({ id, title: titles.get(id) ?? '', spaceId: spaces.get(id) ?? '' }))
  return {
    center: args.pageId,
    nodes,
    edges: edges.filter((e) => kept.has(e.from) && kept.has(e.to)),
    hiddenCount: titles.size - kept.size,
  }
}

// Dynamic list directives: `:::tagged` (first body line is a tag name) lists published pages with
// that tag, and `:::children` lists this page's direct children. Unresolvable bodies yield no results.
export type ListDirectiveName = 'tagged' | 'children'
export const LIST_DIRECTIVE_NAMES: readonly ListDirectiveName[] = ['tagged', 'children']

export function parseTaggedBody(body: string): string | null {
  const line = body.split('\n').map((l) => l.trim()).find((l) => l.length > 0)
  if (!line) return null
  const tag = line.toLowerCase().slice(0, TAG_MAX_LEN)
  return tag || null
}

/** Published pages carrying a tag, the most recently updated first. Only those `subject` can view. */
export async function findPagesByTag(
  db: TenantDb, fga: OpenFgaClient, args: { tag: string; subject: string; spaceId?: string; limit: number },
): Promise<{ id: string; title: string; spaceId: string }[]> {
  const rows = await db.sql<{ id: string; title: string; space_id: string }[]>`
    SELECT p.id, p.title, p.space_id FROM page_tags pt JOIN pages p ON p.id = pt.page_id
    WHERE pt.tag = ${args.tag.trim().toLowerCase().slice(0, TAG_MAX_LEN)}
      AND p.published_at IS NOT NULL AND p.deleted_at IS NULL
      ${args.spaceId !== undefined ? db.sql`AND p.space_id = ${args.spaceId}` : db.sql``}
    ORDER BY p.updated_at DESC, p.id LIMIT ${QUERY_OVER_FETCH}`
  const visible = await filterAuthorized(fga, args.subject, 'view', rows.map((r) => r.id))
  return rows.filter((r) => visible.has(r.id)).slice(0, args.limit).map((r) => ({ id: r.id, title: r.title, spaceId: r.space_id }))
}

/** Of `pageIds`, those that carry the tag. No authorization of its own: the caller filters what is left. */
export async function keepTagged(db: TenantDb, pageIds: string[], tag: string): Promise<string[]> {
  const rows = await db.sql<{ page_id: string }[]>`
    SELECT page_id FROM page_tags WHERE page_id = ANY(${pageIds}) AND tag = ${tag.trim().toLowerCase().slice(0, TAG_MAX_LEN)}`
  return rows.map((r) => r.page_id)
}

// Tag suggestions for the tag editor. A tag is suggested only if the caller can view at least one
// page carrying it, since the tag name itself could reveal hidden pages.
export interface TagSuggestion { tag: string; display: string }

const TAG_SUGGEST_N = 20
const TAG_SUGGEST_OVER_FETCH = 400
const TAG_SUGGEST_CHECKS_MAX = 200 // FGA checks per request

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&')

export async function getSuggestedTags(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { q: string; subject: string; context?: { current_time: string } },
): Promise<TagSuggestion[]> {
  const prefix = args.q.trim().toLowerCase().slice(0, TAG_MAX_LEN)
  const rows = await db.sql<{ tag: string; display: string; page_id: string }[]>`
    SELECT pt.tag, pt.display, pt.page_id FROM page_tags pt
    JOIN pages p ON p.id = pt.page_id
    WHERE p.published_at IS NOT NULL
      AND p.deleted_at IS NULL
      AND pt.tag LIKE ${escapeLike(prefix) + '%'}
    ORDER BY pt.tag ASC, pt.page_id ASC
    LIMIT ${TAG_SUGGEST_OVER_FETCH}
  `
  const byTag = new Map<string, { display: string; pages: string[] }>()
  for (const r of rows) {
    let g = byTag.get(r.tag)
    if (!g) { g = { display: r.display, pages: [] }; byTag.set(r.tag, g) }
    g.pages.push(r.page_id)
  }
  const out: TagSuggestion[] = []
  const viewCache = new Map<string, boolean>()
  let checks = 0
  for (const [tag, g] of byTag) {
    if (out.length >= TAG_SUGGEST_N) break
    let visible = false
    for (const pid of g.pages) {
      let ok = viewCache.get(pid)
      if (ok === undefined) {
        if (checks >= TAG_SUGGEST_CHECKS_MAX) break // a missed suggestion is acceptable, while a leak never is
        checks++
        ok = await check(fga, args.subject, 'view', { type: 'page', id: pid }, args.context)
        viewCache.set(pid, ok)
      }
      if (ok) { visible = true; break }
    }
    if (visible) out.push({ tag, display: g.display })
  }
  return out
}

// Resolve a dynamic list for the viewer. The host page is view-checked (404 otherwise), and every
// result is a published page the viewer can view. Guests and the public site use the baked snapshot.
export async function getListResults(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageId: string; name: ListDirectiveName; body: string; subject: string; context?: { current_time: string } },
): Promise<Backlink[]> {
  const { pageId, name, body, subject, context } = args
  if (!(await check(fga, subject, 'view', { type: 'page', id: pageId }, context))) {
    throw Object.assign(new Error('not found'), { statusCode: 404 })
  }
  if (name === 'tagged') {
    const tag = parseTaggedBody(body)
    if (!tag) return []
    const rows = await db.sql<{ id: string; title: string }[]>`
      SELECT pt.page_id AS id, p.title FROM page_tags pt
      JOIN pages p ON p.id = pt.page_id
      WHERE pt.tag = ${tag}
        AND pt.page_id <> ${pageId}
        AND p.published_at IS NOT NULL
        AND p.deleted_at IS NULL
      ORDER BY p.updated_at DESC
      LIMIT ${QUERY_OVER_FETCH}
    `
    const out: Backlink[] = []
    for (const r of rows) {
      if (out.length >= QUERY_DISPLAY_N) break
      if (await check(fga, subject, 'view', { type: 'page', id: r.id }, context)) out.push({ id: r.id, title: r.title })
    }
    return out
  }
  // `children`: the whole descendant tree in pre-order with depths. Hidden or unpublished nodes are
  // walked through but never emitted, and their visible descendants re-root to the nearest emitted
  // ancestor. The walk keeps a visited set in case corrupt data contains a cycle.
  const rows = await db.sql<{ id: string; title: string; parent_id: string; published: boolean; position: number; depth: number }[]>`
    WITH RECURSIVE d AS (
      SELECT id, title, parent_id, position, (published_at IS NOT NULL) AS published, 1 AS depth
        FROM pages WHERE parent_id = ${pageId} AND deleted_at IS NULL
      UNION ALL
      SELECT p.id, p.title, p.parent_id, p.position, (p.published_at IS NOT NULL) AS published, d.depth + 1
        FROM pages p JOIN d ON p.parent_id = d.id
       WHERE p.deleted_at IS NULL AND d.depth < ${MAX_PAGE_DEPTH}
    )
    SELECT id, title, parent_id, published, position, depth FROM d
    ORDER BY depth ASC, position ASC
    LIMIT ${QUERY_OVER_FETCH}
  `
  type ChildRow = { id: string; title: string; parent_id: string; published: boolean; position: number; depth: number }
  const byParent = new Map<string, ChildRow[]>()
  for (const r of rows) {
    const list = byParent.get(r.parent_id) ?? []
    list.push(r)
    byParent.set(r.parent_id, list)
  }
  const out: Backlink[] = []
  const seen = new Set<string>()
  const walk = async (parentId: string, depth: number): Promise<void> => {
    for (const r of byParent.get(parentId) ?? []) {
      if (out.length >= QUERY_DISPLAY_N) return
      if (seen.has(r.id)) continue
      seen.add(r.id)
      const visible = r.published && (await check(fga, subject, 'view', { type: 'page', id: r.id }, context))
      if (visible) {
        out.push({ id: r.id, title: r.title, depth })
        await walk(r.id, depth + 1)
      } else {
        await walk(r.id, depth)
      }
    }
  }
  await walk(pageId, 0)
  return out
}

// Resolve a list as the anonymous principal for the snapshot baked at publish. It must not use the
// publisher's grants, or member-only titles would reach the public snapshot.
export const PUBLIC_ANON_SUBJECT = 'user:anonymous' // matches `user:*` grants in checks

export async function resolveAnonymousListSnapshot(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageId: string; name: ListDirectiveName; body: string; context?: { current_time: string } },
): Promise<Backlink[]> {
  // A host page that is not public yields an empty snapshot.
  try {
    return await getListResults(db, fga, { pageId: args.pageId, name: args.name, body: args.body, subject: PUBLIC_ANON_SUBJECT, context: args.context })
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode === 404) return []
    throw e
  }
}

// The snapshot stored in `pages.published_query_snapshot`: one entry per list block in document
// order, aligned by position with the same published_md. `spec` is for debugging only.
export interface ListSnapshot {
  readonly v: 1
  readonly blocks: { readonly spec: string; readonly results: Backlink[] }[]
}

// Shared by bake and substitute, which must agree for positional alignment.
function listDirectiveRanges(md: string) {
  return resolveDirectiveRanges(md).filter((d) => (LIST_DIRECTIVE_NAMES as readonly string[]).includes(d.name))
}

// Bake the anonymous snapshot for every list block in `md`, at publish.
export async function bakeListSnapshot(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageId: string; md: string },
): Promise<ListSnapshot> {
  const listDirs = listDirectiveRanges(args.md)
  const blocks: { spec: string; results: Backlink[] }[] = []
  for (const d of listDirs) {
    const body = args.md.slice(d.bodyFrom, d.bodyTo)
    const specLine = `${d.name} ${body.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? ''}`.trim()
    const results = await resolveAnonymousListSnapshot(db, fga, { pageId: args.pageId, name: d.name as ListDirectiveName, body })
    blocks.push({ spec: specLine, results })
  }
  return { v: 1, blocks }
}

// Re-bake the anonymous snapshot of published pages that just became anonymously viewable without
// being republished: made public, inside a space made public, made non-private, or moved into a
// public space. Their snapshot was baked while the anonymous reader could not see them, so it is
// empty. Only pages whose published body holds a list block are touched. `spaceId` selects every
// such page in the space, `pageIds` a given set. Call it after the FGA write that opened them.
export async function rebakeListSnapshots(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageIds?: readonly string[]; spaceId?: string },
): Promise<void> {
  if (!args.spaceId && (!args.pageIds || args.pageIds.length === 0)) return
  const rows = args.spaceId
    ? await db.sql<{ id: string; published_md: string }[]>`
        SELECT id, published_md FROM pages
         WHERE space_id = ${args.spaceId} AND published_md IS NOT NULL AND deleted_at IS NULL
           AND (published_md LIKE '%:::tagged%' OR published_md LIKE '%:::children%')`
    : await db.sql<{ id: string; published_md: string }[]>`
        SELECT id, published_md FROM pages
         WHERE id = ANY(${[...args.pageIds!]}) AND published_md IS NOT NULL AND deleted_at IS NULL
           AND (published_md LIKE '%:::tagged%' OR published_md LIKE '%:::children%')`
  for (const r of rows) {
    const snap = await bakeListSnapshot(db, fga, { pageId: r.id, md: r.published_md })
    await db.sql`UPDATE pages SET published_query_snapshot = ${JSON.stringify(snap)}::jsonb WHERE id = ${r.id}`
  }
}

// The same resolution as a named viewer, for HTML export and print, which render published_md
// without the editor. Uses the viewer's own list, which is wider than the public subset.
export async function resolveListSnapshotForViewer(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageId: string; md: string; subject: string; context?: { current_time: string } },
): Promise<ListSnapshot> {
  const listDirs = listDirectiveRanges(args.md)
  const blocks: { spec: string; results: Backlink[] }[] = []
  for (const d of listDirs) {
    const body = args.md.slice(d.bodyFrom, d.bodyTo)
    const specLine = `${d.name} ${body.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? ''}`.trim()
    const results = await getListResults(db, fga, {
      pageId: args.pageId, name: d.name as ListDirectiveName, body, subject: args.subject, context: args.context,
    })
    blocks.push({ spec: specLine, results })
  }
  return { v: 1, blocks }
}

// Escape a title for a Markdown link label so it cannot inject markup. Parentheses are safe inside
// the label.
function escapeMdLinkText(s: string): string {
  return s.replace(/[\\\[\]]/g, '\\$&').replace(/[\r\n]+/g, ' ')
}

// Render a baked block as a nested Markdown bullet list. Empty results render nothing.
export function renderListSnapshot(results: readonly Backlink[]): string {
  if (results.length === 0) return ''
  return results.map((r) => `${'  '.repeat(r.depth ?? 0)}- [${escapeMdLinkText(r.title)}](/p/${r.id})`).join('\n')
}

// Re-check a baked snapshot before serving it, since listed pages may have become private,
// unpublished or trashed since the host was published. Only removes entries. A dropped
// `:::children` node's descendants move up a level, as in the live list.
export async function confirmListSnapshotForAnon(
  sql: Sql,
  fga: OpenFgaClient,
  snapshot: ListSnapshot | null | undefined,
): Promise<ListSnapshot | null> {
  if (!snapshot || snapshot.v !== 1) return null
  const ids = [...new Set(snapshot.blocks.flatMap((b) => b.results.map((r) => r.id)))]
  if (ids.length === 0) return snapshot
  const live = (await sql<{ id: string }[]>`
    SELECT id::text AS id FROM pages
     WHERE id::text = ANY(${ids}) AND published_at IS NOT NULL AND deleted_at IS NULL
  `).map((r) => r.id)
  const keep = live.length === 0 ? new Set<string>() : await filterAuthorized(fga, PUBLIC_ANON_SUBJECT, 'view', live)
  return {
    v: 1,
    blocks: snapshot.blocks.map((b) => {
      const results: Backlink[] = []
      // The stack holds the current row's ancestors, and each dropped one lifts it a level.
      const stack: { depth: number; dropped: boolean }[] = []
      for (const r of b.results) {
        const depth = r.depth ?? 0
        while (stack.length > 0 && stack[stack.length - 1]!.depth >= depth) stack.pop()
        const dropped = !keep.has(r.id)
        if (!dropped) {
          const lift = stack.filter((s) => s.dropped).length
          results.push(r.depth === undefined ? r : { ...r, depth: depth - lift })
        }
        stack.push({ depth, dropped })
      }
      return { spec: b.spec, results }
    }),
  }
}

// Replace each list directive in `md` with its baked list, end to start so offsets stay valid. A
// block with no matching snapshot entry renders nothing.
export function substituteListSnapshots(md: string, snapshot: ListSnapshot | null | undefined): string {
  const listDirs = listDirectiveRanges(md)
  if (listDirs.length === 0) return md
  let out = md
  for (let i = listDirs.length - 1; i >= 0; i--) {
    const d = listDirs[i]!
    const block = snapshot?.v === 1 ? snapshot.blocks[i] : undefined
    const replacement = block ? renderListSnapshot(block.results) : ''
    out = out.slice(0, d.from) + replacement + out.slice(d.to)
  }
  return out
}

// ── title dictionary + excerpt (auto internal links) ─────────

export interface TitleDictEntry { id: string; title: string }

// Resolves exactly the public page set, as in routes/public.ts.
const DICT_ANON = 'user:anonymous'
// Bounds the client's matching cost (O(dict × visible text)).
const DICT_CAP = 2000
// ListObjects silently truncates at its configured max (1000 by default), so a response this long
// is treated as possibly incomplete. Must not exceed the deployed max. Shared with the public pages
// listing.
export const LIST_OBJECTS_TRUNCATION_FLOOR = 1000

// Confirm `ids` in slices until the time budget is spent. Unreached ids are left out and never
// allowed by default. `exhausted` marks a partial answer.
async function confirmWithinBudget(
  fga: OpenFgaClient,
  principal: string,
  ids: string[],
  budgetMs: number,
  signal?: AbortSignal,
): Promise<{ confirmed: Set<string>; exhausted: boolean }> {
  // One lane: when FGA and the app share a postgres, wider fan-out starves unrelated queries. At
  // about 5 ms per id the default budget covers roughly a fifth of DICT_CAP. The rest fills in on
  // later fetches.
  const SLICE = 200 // budget checked between slices
  const started = Date.now()
  const confirmed = new Set<string>()
  for (let i = 0; i < ids.length; i += SLICE) {
    if (Date.now() - started > budgetMs) return { confirmed, exhausted: true }
    const part = await filterAuthorized(fga, principal, 'view', ids.slice(i, i + SLICE), undefined, 'page', 1, signal)
    for (const id of part) confirmed.add(id)
  }
  return { confirmed, exhausted: false }
}

// The title dictionary for auto internal links. It must only contain titles the caller may view.
// Members use ListObjects, then a filterAuthorized confirm. Share-link guests get the public set
// (published pages viewable by the anonymous principal), never a reverse lookup on the link. When
// ListObjects may be truncated, candidates come from the DB instead.
export async function getTitleDictionary(
  db: TenantDb,
  fga: OpenFgaClient,
  // `signal` aborts between batches when the client has gone. `budgetMs` (default 2000) bounds the
  // checker time even behind proxies that keep the socket open. A partial answer sets `degraded`.
  args: { subject: string; signal?: AbortSignal; budgetMs?: number },
): Promise<{ entries: TitleDictEntry[]; capped: boolean; degraded?: boolean }> {
  const isGuest = args.subject.startsWith('share_link:')
  const principal = isGuest ? DICT_ANON : args.subject
  const { objects } = await fga.listObjects({ user: principal, relation: 'view', type: 'page' })
  const ids = (objects ?? []).map((o: string) => o.replace(/^page:/, ''))

  if (ids.length >= LIST_OBJECTS_TRUNCATION_FLOOR) {
    // Possibly truncated: take the newest pages from the DB as candidates and let the confirm below
    // decide every entry.
    const rows = isGuest
      ? await db.sql<{ id: string; title: string }[]>`
          SELECT id, title FROM pages WHERE published_at IS NOT NULL AND deleted_at IS NULL
          ORDER BY updated_at DESC LIMIT ${DICT_CAP + 1}`
      : await db.sql<{ id: string; title: string }[]>`
          SELECT id, title FROM pages WHERE deleted_at IS NULL
          ORDER BY updated_at DESC LIMIT ${DICT_CAP + 1}`
    const capped = rows.length > DICT_CAP
    const windowRows = capped ? rows.slice(0, DICT_CAP) : rows
    const { confirmed, exhausted } = await confirmWithinBudget(fga, principal, windowRows.map((r) => r.id), args.budgetMs ?? 2000, args.signal)
    return { entries: windowRows.filter((r) => confirmed.has(r.id)), capped, ...(exhausted ? { degraded: true } : {}) }
  }

  if (ids.length === 0) return { entries: [], capped: false }
  // RLS narrows the shared store's answer to this tenant. Members may also link to viewable drafts.
  const rows = isGuest
    ? await db.sql<{ id: string; title: string }[]>`
        SELECT id, title FROM pages WHERE id = ANY(${ids}) AND published_at IS NOT NULL AND deleted_at IS NULL
        ORDER BY updated_at DESC LIMIT ${DICT_CAP + 1}`
    : await db.sql<{ id: string; title: string }[]>`
        SELECT id, title FROM pages WHERE id = ANY(${ids}) AND deleted_at IS NULL
        ORDER BY updated_at DESC LIMIT ${DICT_CAP + 1}`
  const capped = rows.length > DICT_CAP
  const windowRows = capped ? rows.slice(0, DICT_CAP) : rows
  // A final confirm over the capped window.
  const { confirmed, exhausted } = await confirmWithinBudget(fga, principal, windowRows.map((r) => r.id), args.budgetMs ?? 2000, args.signal)
  return { entries: windowRows.filter((r) => confirmed.has(r.id)), capped, ...(exhausted ? { degraded: true } : {}) }
}

// The hover-card excerpt: a prefix of the published Markdown (null for a draft). The client renders
// it with the DOM-safe renderer, never innerHTML.
export async function getExcerpt(
  db: TenantDb,
  fga: OpenFgaClient,
  // Members only: a share link does not grant a guest the space's name.
  args: { pageId: string; subject: string; context?: { current_time: string }; includeSpace?: boolean },
): Promise<{ title: string; excerpt: string | null; space: string | null; icon?: string }> {
  const canView = await check(fga, args.subject, 'view', { type: 'page', id: args.pageId }, args.context)
  if (!canView) throw Object.assign(new Error('not found'), { statusCode: 404 })
  const [row] = await db.sql<[{ title: string; published_md: string | null; space_name: string | null; icon: string | null }]>`
    SELECT p.title, p.published_md, p.icon, s.name AS space_name
    FROM pages p LEFT JOIN spaces s ON s.id = p.space_id AND s.tenant_id = p.tenant_id
    WHERE p.id = ${args.pageId}
  `
  if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })
  const md = (row.published_md ?? '').trim()
  return { title: row.title, excerpt: md ? md.slice(0, 400) : null, space: args.includeSpace ? (row.space_name ?? null) : null, ...(row.icon ? { icon: row.icon } : {}) }
}

// ── Fastify plugin ────────────────────────────────────────────────────────

type CommentAudienceBody = { Params: { pageId: string }; Body: { guests?: boolean; members?: boolean } }

// The page-level comment-audience override, shared by the PATCH route and its deprecated PUT alias.
async function setPageCommentAudience(app: FastifyInstance, req: FastifyRequest<CommentAudienceBody>) {
  await requireVerb(app.fga, req.user.sub, req.params.pageId, 'share')
  await requireNotTrashed(req.db, req.params.pageId)
  const cur = await readPageCommentAudience(app.fga, req.params.pageId)
  const obj = `page:${req.params.pageId}`
  const writes: { user: string; relation: string; object: string }[] = []
  const deletes: { user: string; relation: string; object: string }[] = []
  const apply = (want: boolean | undefined, have: boolean, user: string) => {
    if (want === undefined || want === have) return
    ;(want ? writes : deletes).push({ user, relation: 'comment_open', object: obj })
  }
  apply(req.body?.guests, cur.guests, 'share_link:*')
  apply(req.body?.members, cur.members, 'user:*')
  if (deletes.length) await deleteTuples(app.fga, deletes)
  if (writes.length) await writeTuples(app.fga, writes)
  return { guests: req.body?.guests ?? cur.guests, members: req.body?.members ?? cur.members }
}

export async function pagesPlugin(app: FastifyInstance) {
  // Members create drafts, while a space-edit-link guest creates a published page. Template and duplicate
  // seeds are never forwarded for guests.
  app.post<{ Params: { spaceId: string }; Body: { title?: string; parentId?: string | null; fromPageId?: string | null; templateId?: string | null } }>(
    '/spaces/:spaceId/pages', { config: { guest: 'edit' } }, async (req, reply) => {
      // All fields are optional, but a bodyless POST is still refused, like its neighbours.
      const body = requireBody(req.body)
      if (!req.user) {
        if (!req.guest) return problemFromLegacy(reply, 401, 'unauthorized')
        // Per-link and per-session create cap, checked before any work.
        if (!(await guestCreatePageRateAllowed(app.valkey, req.db, { tenantId: req.tenant.id, shareLinkId: req.guest.shareLinkId, anonId: req.guest.anonId }))) {
          // No page exists yet, so the flag carries the space only.
          await recordAbuseFlag(app.valkey, req.db, {
            tenantId: req.tenant.id, eventType: 'abuse.rate_capped_create',
            pageId: null, spaceId: req.params.spaceId, actor: abuseActor(req, `guest:${req.guest.shareLinkId}`),
            linkId: req.guest.shareLinkId,
            // The space edit check normally runs later in guestCreatePublishPage.
            authorize: () => check(app.fga, `share_link:${req.guest!.shareLinkId}`, 'edit', { type: 'space', id: req.params.spaceId }, { current_time: new Date().toISOString() }),
          })
          return tooManyRequests(reply, { code: 'create_rate', retryAfterS: API_RATE_LIMIT_WINDOW_S, detail: 'rate limited', extras: { reason: 'create_rate' } })
        }
        try {
          const page = await guestCreatePublishPage(req.db, app.fga, app.searchDriver, app.storageDriver, {
            tenantId: req.tenant.id,
            spaceId: req.params.spaceId,
            shareLinkId: req.guest.shareLinkId,
            anonId: req.guest.anonId,
            title: body.title,
            parentId: body.parentId ?? null,
            plan: req.tenant.plan,
          })
          return reply.code(201).send(page)
        } catch (e) {
          if ((e as { code?: string }).code === 'storage_quota') return problem(reply, 402, 'storage_quota', 'storage quota exceeded')
          throw e
        }
      }
      try {
        const page = await createPage(req.db, app.fga, app.searchDriver, {
          tenantId: req.tenant.id,
          spaceId: req.params.spaceId,
          userId: req.user.sub,
          title: body.title,
          parentId: body.parentId ?? null,
          fromPageId: body.fromPageId ?? null,
          templateId: body.templateId ?? null,
          plan: req.tenant.plan,
          storage: app.storageDriver,
        })
        return reply.code(201).send(page)
      } catch (e) {
        if ((e as { code?: string }).code === 'storage_quota') return problem(reply, 402, 'storage_quota', 'storage quota exceeded')
        throw e
      }
    },
  )

  // Move or reorder (merge-patch). parentId null = top level, afterId null = first position.
  app.patch<{ Params: { pageId: string }; Body: { parentId?: string | null; afterId?: string | null; spaceId?: string | null } }>(
    '/pages/:pageId/move', async (req) => {
      // A missing body is refused. Reading it as `{}` would be a destructive move.
      const body = requireBody(req.body)
      return movePage(req.db, app.fga, app.searchDriver, {
        pageId: req.params.pageId,
        userId: req.user.sub,
        parentId: body.parentId,
        afterId: body.afterId,
        spaceId: body.spaceId ?? null,
      })
    },
  )

  // The whole space tree, for a member or a guest whose link is for this space.
  app.get<{ Params: { spaceId: string }; Querystring: { limit?: string; cursor?: string } }>('/spaces/:spaceId/pages', { config: { guest: 'view' } }, async (req, reply) => {
    let subject: string
    let context: { current_time: string } | undefined
    if (req.user) {
      subject = `user:${req.user.sub}`
    } else if (req.guest) {
      if (req.guest.resource.type !== 'space' || req.guest.resource.id !== req.params.spaceId) {
        return problem(reply, 403, 'guest_scope', 'forbidden')
      }
      subject = `share_link:${req.guest.shareLinkId}`
      context = { current_time: new Date().toISOString() }
    } else {
      return problemFromLegacy(reply, 401, 'unauthorized')
    }
    // Guests get the bounded walk. Members are not capped here: they use the branch route, and `limit`
    // only requests a partial first paint.
    if (req.guest) {
      return listPagesGuestBounded(app.valkey, req.db, app.fga, {
        spaceId: req.params.spaceId, subject, tenantId: req.tenant.id,
        ...(context ? { context } : {}),
        ...(req.query.cursor ? { cursor: req.query.cursor } : {}),
      })
    }
    const limitRaw = (req.query as { limit?: string } | undefined)?.limit
    const firstN = limitRaw != null ? Math.min(100, Math.max(1, Number.parseInt(limitRaw, 10) || 0)) || undefined : undefined
    const pages = await listPages(req.db, app.fga, { spaceId: req.params.spaceId, subject, context, firstN })
    return { pages, truncated: false }
  })

  // The first paint: the root branch, plus the path to `open` if given (see paintTree).
  app.get<{ Params: { spaceId: string }; Querystring: { open?: string; limit?: string } }>(
    '/spaces/:spaceId/pages/paint', { config: { guest: 'view' } }, async (req, reply) => {
      let subject: string
      let context: { current_time: string } | undefined
      if (req.user) {
        subject = `user:${req.user.sub}`
      } else if (req.guest) {
        if (req.guest.resource.type !== 'space' || req.guest.resource.id !== req.params.spaceId) {
          return problem(reply, 403, 'guest_scope', 'forbidden')
        }
        subject = `share_link:${req.guest.shareLinkId}`
        context = { current_time: new Date().toISOString() }
      } else {
        return problemFromLegacy(reply, 401, 'unauthorized')
      }
      const asked = Number.parseInt(req.query.limit ?? '', 10)
      const painted = await paintTree(req.db, app.fga, {
        spaceId: req.params.spaceId, subject,
        ...(context ? { context } : {}),
        ...(req.query.open ? { open: req.query.open } : {}),
        ...(Number.isFinite(asked) ? { limit: asked } : {}),
      })
      // Cursors are sealed to the branch they continue.
      return {
        branches: painted.branches.map((b) => ({ ...b, nextCursor: sealNext(b.nextCursor, req.tenant.id, branchScope(req.params.spaceId, b.parentId)) })),
      }
    })

  // One branch of the tree (see listBranch). Guests are limited to their own space.
  app.get<{ Params: { spaceId: string }; Querystring: { parent?: string; cursor?: string; limit?: string } }>(
    '/spaces/:spaceId/pages/branch', { config: { guest: 'view' } }, async (req, reply) => {
      let subject: string
      let context: { current_time: string } | undefined
      if (req.user) {
        subject = `user:${req.user.sub}`
      } else if (req.guest) {
        if (req.guest.resource.type !== 'space' || req.guest.resource.id !== req.params.spaceId) {
          return problem(reply, 403, 'guest_scope', 'forbidden')
        }
        subject = `share_link:${req.guest.shareLinkId}`
        context = { current_time: new Date().toISOString() }
      } else {
        return problemFromLegacy(reply, 401, 'unauthorized')
      }
      const asked = Number.parseInt(req.query.limit ?? '', 10)
      // `parent` absent (or the literal "root") means the space's root branch.
      const parentRaw = req.query.parent
      const parentId = !parentRaw || parentRaw === 'root' ? null : parentRaw
      const scope = branchScope(req.params.spaceId, parentId)
      const cursor = openCursor(req.query.cursor, req.tenant.id, scope)
      const branch = await listBranch(req.db, app.fga, {
        spaceId: req.params.spaceId, parentId, subject,
        ...(context ? { context } : {}),
        ...(Number.isFinite(asked) ? { limit: asked } : {}),
        ...(cursor ? { cursor } : {}),
      })
      return { ...branch, nextCursor: sealNext(branch.nextCursor, req.tenant.id, scope) }
    })

  // The branch cursors leading to a page (see pathToPage). Same guest rules as the branch route.
  app.get<{ Params: { spaceId: string; pageId: string }; Querystring: { limit?: string } }>(
    '/spaces/:spaceId/pages/:pageId/path', { config: { guest: 'view' } }, async (req, reply) => {
      let subject: string
      let context: { current_time: string } | undefined
      if (req.user) {
        subject = `user:${req.user.sub}`
      } else if (req.guest) {
        if (req.guest.resource.type !== 'space' || req.guest.resource.id !== req.params.spaceId) {
          return problem(reply, 403, 'guest_scope', 'forbidden')
        }
        subject = `share_link:${req.guest.shareLinkId}`
        context = { current_time: new Date().toISOString() }
      } else {
        return problemFromLegacy(reply, 401, 'unauthorized')
      }
      const asked = Number.parseInt(req.query.limit ?? '', 10)
      const path = await pathToPage(req.db, app.fga, {
        spaceId: req.params.spaceId, pageId: req.params.pageId, subject,
        ...(context ? { context } : {}),
        ...(Number.isFinite(asked) ? { limit: asked } : {}),
      })
      return { ...path, levels: path.levels.map((l) => ({ ...l, cursor: sealNext(l.cursor, req.tenant.id, branchScope(req.params.spaceId, l.parentId)) })) }
    })

  // Breadcrumbs for the assistant panel's page cards (see pageAncestorTitles). POST for a batch of
  // ids, like `/spaces/resolve`. Members only.
  app.post<{ Params: { spaceId: string }; Body: { ids?: unknown } }>(
    '/spaces/:spaceId/pages/ancestors', async (req, reply) => {
      if (!req.user) return problemFromLegacy(reply, 401, 'unauthorized')
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((x): x is string => typeof x === 'string') : []
      const ancestors = await pageAncestorTitles(req.db, app.fga, {
        spaceId: req.params.spaceId, pageIds: ids, subject: `user:${req.user.sub}`,
      })
      return reply.send({ ancestors })
    })

  // Placeholder chains after the first paint. Members only.
  app.get<{ Params: { spaceId: string }; Querystring: { parent?: string; cursor?: string } }>(
    '/spaces/:spaceId/pages/tree-placeholders', async (req, reply) => {
      if (!req.user) return problemFromLegacy(reply, 401, 'unauthorized')
      const parentRaw = req.query.parent
      return branchPlaceholders(app.valkey, req.db, app.fga, {
        spaceId: req.params.spaceId,
        parentId: !parentRaw || parentRaw === 'root' ? null : parentRaw,
        subject: `user:${req.user.sub}`,
        tenantId: req.tenant.id,
        groups: req.user.groups,
        ...(req.query.cursor ? { cursor: req.query.cursor } : {}),
      })
    })

  // The guest view's space header (name and icon only). Guests only for their own space.
  app.get<{ Params: { spaceId: string } }>('/spaces/:spaceId/info', { config: { guest: 'view' } }, async (req, reply) => {
    if (!req.user) {
      if (!req.guest || req.guest.resource.type !== 'space' || req.guest.resource.id !== req.params.spaceId) {
        return req.guest ? problem(reply, 403, 'guest_scope', 'forbidden') : problemFromLegacy(reply, 401, 'unauthorized')
      }
    } else {
      if (!(await check(app.fga, `user:${req.user.sub}`, 'view', { type: 'space', id: req.params.spaceId }))) {
        return problem(reply, 404, 'not_found', 'not found')
      }
    }
    // homePageId is view-checked for the caller.
    const viewer = req.user
      ? { fga: app.fga, subject: `user:${req.user.sub}` }
      : { fga: app.fga, subject: `share_link:${req.guest!.shareLinkId}`, context: { current_time: new Date().toISOString() } }
    const info = await getSpaceInfo(req.db, req.params.spaceId, viewer)
    if (!info) return problem(reply, 404, 'not_found', 'not found')
    return info
  })

  app.get<{ Params: { spaceId: string }; Querystring: { limit?: string; cursor?: string; q?: string } }>(
    '/spaces/:spaceId/pages-overview', async (req) => {
      const scope = `pages-overview:${req.params.spaceId}`
      const page = await listSpacePagesOverview(req.db, app.fga, {
        spaceId: req.params.spaceId, userId: req.user.sub,
        limit: limitParam(req.query?.limit), cursor: openCursor(req.query?.cursor, req.tenant.id, scope), q: req.query?.q,
      })
      return { ...page, nextCursor: sealNext(page.nextCursor, req.tenant.id, scope) }
    })

  app.get<{ Params: { pageId: string } }>('/pages/:pageId', async (req) => {
    return getPage(req.db, app.fga, { pageId: req.params.pageId, userId: req.user.sub })
  })

  // Rename, for members or edit-link guests.
  app.patch<{ Params: { pageId: string }; Body: { title: string } }>(
    '/pages/:pageId', { config: { guest: 'edit' } }, async (req) => {
      const body = requireBody(req.body)
      return updatePage(req.db, app.fga, app.searchDriver, {
        pageId: req.params.pageId,
        ...(req.user ? { userId: req.user.sub } : { guest: { shareLinkId: req.guest!.shareLinkId, anonId: req.guest!.anonId } }),
        title: body.title,
      })
    },
  )

  // DELETE trashes the page and its subtree. `?permanent=true` deletes permanently (see
  // permanentlyDeletePage). Any other value is a 400 before any lookup.
  app.delete<{ Params: { pageId: string }; Querystring: { permanent?: unknown } }>('/pages/:pageId', async (req, reply) => {
    const permanent = req.query?.permanent
    if (permanent !== undefined && permanent !== 'true' && permanent !== 'false') {
      throw Object.assign(new Error('permanent must be true or false'), { statusCode: 400, code: 'invalid_parameter' })
    }
    const args = { pageId: req.params.pageId, userId: req.user.sub }
    if (permanent === 'true') await permanentlyDeletePage(req.db, app.fga, app.searchDriver, args)
    else await trashPage(req.db, app.fga, app.searchDriver, args)
    return reply.code(204).send()
  })

  app.post<{ Params: { pageId: string } }>('/pages/:pageId/restore', async (req, reply) => {
    const r = await restorePage(req.db, app.fga, app.searchDriver, { pageId: req.params.pageId, userId: req.user.sub })
    return reply.code(200).send(r)
  })

  // Members only.
  app.get<{ Params: { spaceId: string } }>('/spaces/:spaceId/trash', async (req) => {
    return listSpaceTrash(req.db, app.fga, { spaceId: req.params.spaceId, userId: req.user.sub })
  })

  // Bulk operations are member-only and return a per-page result map.
  app.post<{ Params: { spaceId: string }; Body: { pageIds?: unknown } }>('/spaces/:spaceId/pages/bulk-delete', async (req, reply) => {
    const pageIds = Array.isArray(req.body?.pageIds) ? req.body.pageIds.filter((x): x is string => typeof x === 'string') : []
    const r = await bulkDeletePages(req.db, app.fga, app.searchDriver, { spaceId: req.params.spaceId, pageIds, userId: req.user.sub })
    return reply.code(200).send(r)
  })

  // `flush` drains each page's live draft first, as the single /publish route does.
  app.post<{ Params: { spaceId: string }; Body: { pageIds?: unknown } }>('/spaces/:spaceId/pages/bulk-publish', async (req, reply) => {
    const pageIds = Array.isArray(req.body?.pageIds) ? req.body.pageIds.filter((x): x is string => typeof x === 'string') : []
    const flush = (pageId: string) => flushDraft(app.valkey, docName(req.tenant.id, pageId))
    const r = await bulkPublishPages(req.db, app.fga, app.searchDriver, app.storageDriver, { spaceId: req.params.spaceId, pageIds, userId: req.user.sub, plan: req.tenant.plan, flush, valkey: app.valkey })
    return reply.code(200).send(r)
  })

  // `private: true` makes the selection private, `false` clears it.
  app.post<{ Params: { spaceId: string }; Body: { pageIds?: unknown; private?: unknown } }>('/spaces/:spaceId/pages/bulk-visibility', async (req, reply) => {
    const pageIds = Array.isArray(req.body?.pageIds) ? req.body.pageIds.filter((x): x is string => typeof x === 'string') : []
    if (typeof req.body?.private !== 'boolean') return problemFromLegacy(reply, 400, 'private (boolean) required')
    const r = await bulkSetPageVisibility(req.db, app.fga, app.searchDriver, {
      spaceId: req.params.spaceId, pageIds, makePrivate: req.body.private,
      tenantId: req.tenant.id, userId: req.user.sub, plan: req.tenant.plan,
    })
    return reply.code(200).send(r)
  })

  // Bulk move requires manage on both spaces, while a single-page move only needs edit on the destination.
  app.post<{ Params: { spaceId: string }; Body: { pageIds?: unknown; targetSpaceId?: unknown } }>('/spaces/:spaceId/pages/bulk-move', async (req, reply) => {
    const pageIds = Array.isArray(req.body?.pageIds) ? req.body.pageIds.filter((x): x is string => typeof x === 'string') : []
    const targetSpaceId = typeof req.body?.targetSpaceId === 'string' ? req.body.targetSpaceId : ''
    if (!targetSpaceId) return problemFromLegacy(reply, 400, 'targetSpaceId required')
    const r = await bulkMovePages(req.db, app.fga, app.searchDriver, {
      spaceId: req.params.spaceId, targetSpaceId, pageIds, userId: req.user.sub,
    })
    return reply.code(200).send(r)
  })

  // Publish the current draft (edit-gated), for members or edit-link guests.
  app.post<{ Params: { pageId: string } }>('/pages/:pageId/publish', { config: { guest: 'edit' } }, async (req, reply) => {
    const p = principalForPage(req, req.params.pageId)
    // Per-link and per-session publish cap for guests, checked before any work. The response carries
    // only a static reason code.
    if (req.guest && !(await guestPublishRateAllowed(app.valkey, req.db, { tenantId: req.tenant.id, shareLinkId: req.guest.shareLinkId, anonId: req.guest.anonId }))) {
      // Flag the refusal for moderation. The throttle keeps a flood to one Valkey round-trip.
      await recordAbuseFlag(app.valkey, req.db, {
        tenantId: req.tenant.id, eventType: 'abuse.rate_capped_publish',
        pageId: req.params.pageId, actor: abuseActor(req, `guest:${req.guest.shareLinkId}`),
        linkId: req.guest.shareLinkId,
        // The cap runs before the edit check, so check the token reaches this page before flagging it.
        authorize: () => check(app.fga, `share_link:${req.guest!.shareLinkId}`, 'edit', { type: 'page', id: req.params.pageId }, { current_time: new Date().toISOString() }),
        spaceId: async () => (await req.db.sql<[{ space_id: string }?]>`SELECT space_id FROM pages WHERE id = ${req.params.pageId}`)[0]?.space_id ?? null,
      })
      return tooManyRequests(reply, { code: 'publish_rate', retryAfterS: API_RATE_LIMIT_WINDOW_S, detail: 'rate limited', extras: { reason: 'publish_rate' } })
    }
    try {
      return await flushAndPublishPage({ db: req.db, fga: app.fga, driver: app.searchDriver, storage: app.storageDriver, valkey: app.valkey }, {
        tenantId: req.tenant.id, pageId: req.params.pageId, ...p, plan: req.tenant.plan,
        abuseActor: abuseActor(req, p.createdBy), shareLinkId: req.guest?.shareLinkId ?? null,
        mentions: true, // ignored for guests
      })
    } catch (e) {
      if ((e as { code?: string }).code === 'storage_quota') return problem(reply, 402, 'storage_quota', 'storage quota exceeded')
      // Abuse-filter rejection: 422 with the static reason code, never the offending content.
      const reason = (e as { reason?: string }).reason
      if ((e as { statusCode?: number }).statusCode === 422 && reason) return problem(reply, 422, reason, 'publish rejected', { reason })
      throw e
    }
  })

  // Toggle one task checkbox on the published page without a revision (edit-gated). The client has
  // already flipped the draft, so flush it first.
  app.post<{ Params: { pageId: string }; Body: { index: number; to?: boolean } }>(
    '/pages/:pageId/tasks/toggle', { config: { guest: 'edit' } }, async (req) => {
      const body = requireBody(req.body)
      const p = principalForPage(req, req.params.pageId)
      await flushDraft(app.valkey, docName(req.tenant.id, req.params.pageId))
      return toggleTask(req.db, app.fga, app.searchDriver, {
        pageId: req.params.pageId, subject: p.subject, createdBy: p.createdBy, index: body.index,
        // Optional. Tells a folded flip from one that never arrived.
        to: typeof body.to === 'boolean' ? body.to : undefined,
        context: p.context,
      })
    },
  )

  // Published content and draft state (view-gated), for members and guests.
  app.get<{ Params: { pageId: string } }>('/pages/:pageId/published', { config: { guest: 'view' } }, async (req) => {
    const { subject, context } = principalForPage(req, req.params.pageId)
    return getPublished(req.db, app.fga, { pageId: req.params.pageId, subject, context })
  })

  // Record a page read for analytics. The reading view calls this once on mount, so editor opens and
  // polling do not count. Members are recorded by name and guests only in aggregate.
  app.post<{ Params: { pageId: string } }>('/pages/:pageId/view', { config: { guest: 'view' } }, async (req, reply) => {
    const { subject, context } = principalForPage(req, req.params.pageId)
    // If the check itself errors, skip recording and return 204 so the page still loads. A clean
    // `false` still 404s.
    let canView: boolean
    try {
      canView = await check(app.fga, subject, 'view', { type: 'page', id: req.params.pageId }, context)
    } catch (e) {
      req.log.warn({ err: e, pageId: req.params.pageId }, 'page-view record skipped: authz check unavailable')
      return reply.code(204).send()
    }
    if (!canView) {
      return problem(reply, 404, 'not_found', 'not found')
    }
    // Dedup key: member sub, or the guest's per-session anonId. The collector handles entitlement and
    // bucketing.
    const tenant = { id: req.tenant.id, plan: req.tenant.plan }
    await collectPageViewEvent(req.user
      ? { tenant, pageId: req.params.pageId, viewerClass: 'member', memberSub: req.user.sub, dedupKey: req.user.sub }
      : { tenant, pageId: req.params.pageId, viewerClass: 'guest', dedupKey: req.guest?.anonId ?? `g:${req.guest?.shareLinkId ?? ''}` },
    ).catch(() => {})
    return reply.code(204).send()
  })

  // Backlinks, for members and guests. Each result is view-checked.
  app.get<{ Params: { pageId: string } }>('/pages/:pageId/backlinks', { config: { guest: 'view' } }, async (req) => {
    const { subject, context } = principalForPage(req, req.params.pageId)
    return getBacklinks(req.db, app.fga, { pageId: req.params.pageId, subject, context })
  })

  // Related pages. Members only.
  app.get<{ Params: { pageId: string } }>('/pages/:pageId/related', async (req) => {
    const { subject, context } = principalForPage(req, req.params.pageId)
    return getRelatedPages(req.db, app.fga, { pageId: req.params.pageId, subject, context })
  })

  // Page-level comment audience. Members (`user:*`) and guests (`share_link:*`) toggle independently.
  // A page can open comments its space keeps closed but cannot close below the space.
  app.get<{ Params: { pageId: string } }>('/pages/:pageId/comment-audience', async (req) => {
    await requireVerb(app.fga, req.user.sub, req.params.pageId, 'share')
    await requireNotTrashed(req.db, req.params.pageId)
    return readPageCommentAudience(app.fga, req.params.pageId)
  })
  // PUT is a deprecated alias.
  app.patch<CommentAudienceBody>('/pages/:pageId/comment-audience', (req) => setPageCommentAudience(app, req))
  app.put<CommentAudienceBody>('/pages/:pageId/comment-audience', { preHandler: deprecatedAlias() }, (req) => setPageCommentAudience(app, req))

  // Member typeahead for the page permissions dialog, gated on page manage (who can already grant).
  app.get<{ Params: { pageId: string }; Querystring: { q?: string } }>('/pages/:pageId/member-candidates', async (req) => {
    await requireVerb(app.fga, req.user.sub, req.params.pageId, 'share')
    await requireNotTrashed(req.db, req.params.pageId)
    return searchMemberCandidates(req.db, req.query.q ?? '')
  })

  app.get<{ Params: { pageId: string }; Querystring: { depth?: string } }>('/pages/:pageId/graph', async (req) => {
    const { subject, context } = principalForPage(req, req.params.pageId)
    // Clamp to 1..3: 4+ becomes 3, anything else invalid becomes 1.
    const parsed = Number.parseInt(req.query.depth ?? '1', 10)
    const depth = (Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 3) : 1) as GraphDepth
    return getLocalGraph(req.db, app.fga, { pageId: req.params.pageId, depth, subject, context })
  })

  // Resolve a `:::tagged` / `:::children` list. Members only, since guests see the baked snapshot. An
  // unknown directive name returns an empty list.
  app.get<{ Params: { pageId: string }; Querystring: { name?: string; body?: string } }>('/pages/:pageId/list', async (req) => {
    const name = req.query.name
    if (name !== 'tagged' && name !== 'children') return [] as Backlink[]
    const { subject, context } = principalForPage(req, req.params.pageId)
    return getListResults(req.db, app.fga, { pageId: req.params.pageId, name, body: req.query.body ?? '', subject, context })
  })

  // Tag suggestions. Members only.
  app.get<{ Querystring: { q?: string } }>('/tags/suggest', async (req) => {
    return getSuggestedTags(req.db, app.fga, { q: req.query.q ?? '', subject: `user:${req.user.sub}` })
  })

  // The title dictionary for auto internal links (see getTitleDictionary). :pageId only anchors the
  // guest token.
  app.get<{ Params: { pageId: string } }>('/pages/:pageId/title-dictionary', { config: { guest: 'view' } }, async (req, reply) => {
    const { subject, context } = principalForPage(req, req.params.pageId)
    // Any FGA failure returns an empty dictionary (links render as plain text). A 500 would have
    // the client retrying forever.
    try {
      // Check the anchor page first so an arbitrary id cannot trigger the expensive lookup.
      if (!(await check(app.fga, subject, 'view', { type: 'page', id: req.params.pageId }, context))) {
        return problem(reply, 404, 'not_found', 'not found')
      }
      // Short per-(tenant, subject) cache, cleared for the tenant on dictionary invalidation. Bypassed
      // for confined API keys, whose subject is the owner's.
      const cached = currentAuthzScope()?.restriction == null ? getCachedTitleDict(req.tenant.id, subject) : undefined
      if (cached) return cached
      // On a miss, answer empty at once (degraded) and fill the cache in the background, single-flight
      // per (tenant, subject) on its own TenantDb. The generation is read before computing, so a revoke
      // mid-fill makes the store refuse it. On success, ping clients to refetch without bumping the
      // generation. The fill is not tied to this request's lifetime, and the time budget bounds it.
      if (beginTitleDictFill(req.tenant.id, subject)) {
        const tenant = req.tenant
        const log = req.log
        void (async () => {
          let bg: TenantDb | undefined
          try {
            bg = await acquireTenantDb(tenant)
            const gen = titleDictGeneration(tenant.id)
            const fresh = await getTitleDictionary(bg, app.fga, { subject })
            setCachedTitleDict(tenant.id, subject, fresh, Date.now(), gen)
            // Clients get a payload-free ping. The marker only lets tests tell fill pings apart.
            void app.valkey.publish(`${DICT_CHANNEL_PREFIX}${tenant.id}`, JSON.stringify({ filled: true })).catch(() => {})
          } catch (e) {
            // error-capture: handled-by pino hook: `log` is req.log, and its warn with { err } is reported at level warning
            log.warn({ err: e }, 'title-dictionary background fill failed; next miss retries')
          } finally {
            endTitleDictFill(tenant.id, subject)
            // Nobody awaits this, so a rejection here would end the process.
            await bg?.release().catch(() => {})
          }
        })()
      }
      return { entries: [], capped: false, degraded: true }
    } catch (e) {
      req.log.warn({ err: e, pageId: req.params.pageId }, 'title-dictionary degraded: authz backend unavailable')
      return { entries: [], capped: false, degraded: true }
    }
  })

  // Which of the posted link targets the viewer can view. The rest render as dead links. FGA only,
  // so missing and hidden pages look the same. Available to guests.
  app.post<{ Body: { ids?: unknown } }>('/pages/link-status', { config: { guest: 'view' } }, async (req, reply) => {
    const { subject, context } = batchPrincipal(req)
    const raw = Array.isArray(req.body?.ids) ? req.body!.ids : []
    const ids = [...new Set(raw.filter((x): x is string => typeof x === 'string' && x.length > 0))]
    // Refuse over the cap instead of truncating: the editor reads a missing id as a dead link, but
    // treats an error as unknown and leaves links alone.
    if (ids.length > MAX_LINK_STATUS_IDS) {
      return problem(reply, 400, 'too_many_ids', `too many ids: ${ids.length} (max ${MAX_LINK_STATUS_IDS})`)
    }
    const viewable = await filterAuthorized(app.fga, subject, 'view', ids, context)
    return reply.send({ viewable: [...viewable] })
  })

  // The hover-card excerpt.
  app.get<{ Params: { pageId: string } }>('/pages/:pageId/excerpt', { config: { guest: 'view' } }, async (req) => {
    const { subject, context } = principalForPage(req, req.params.pageId)
    return getExcerpt(req.db, app.fga, { pageId: req.params.pageId, subject, context, includeSpace: !!req.user && !req.guest })
  })

  // Fetch an allowlisted embed URL for a viewable page. resolveEmbed applies the allowlist and SSRF
  // guard. An empty allowlist disables external embeds.
  app.get<{ Params: { pageId: string }; Querystring: { url?: string } }>('/pages/:pageId/embed', { config: { guest: 'view' } }, async (req, reply) => {
    const { subject, context } = principalForPage(req, req.params.pageId)
    const url = req.query?.url
    if (!url) return problemFromLegacy(reply, 400, 'url is required')
    // Select this tenant's row explicitly, in addition to RLS. `LIMIT 1` would read an arbitrary
    // tenant's row from a shared table.
    const [row] = await req.db.sql<{ embed_providers: string[] }[]>`SELECT embed_providers FROM tenant_settings WHERE tenant_id = ${req.tenant.id}`
    try {
      return await resolveEmbed({ fga: app.fga }, { principal: subject, pageId: req.params.pageId, url, allowlist: row?.embed_providers ?? [], context })
    } catch (e) {
      if (e instanceof EmbedDeniedError || (e as { statusCode?: number })?.statusCode === 403) {
        return problem(reply, 403, 'embed_not_available', 'embed not available')
      }
      throw e
    }
  })

  // Whether an allowlisted URL may be framed, from its X-Frame-Options / CSP headers only. Same
  // checks as /embed above.
  app.get<{ Params: { pageId: string }; Querystring: { url?: string } }>('/pages/:pageId/embed/frameability', { config: { guest: 'view' } }, async (req, reply) => {
    const { subject, context } = principalForPage(req, req.params.pageId)
    const url = req.query?.url
    if (!url) return problemFromLegacy(reply, 400, 'url is required')
    const [row] = await req.db.sql<{ embed_providers: string[] }[]>`SELECT embed_providers FROM tenant_settings WHERE tenant_id = ${req.tenant.id}`
    try {
      const { verdict } = await checkFrameability({ fga: app.fga }, { principal: subject, pageId: req.params.pageId, url, allowlist: row?.embed_providers ?? [], context })
      return { verdict }
    } catch (e) {
      if (e instanceof EmbedFrameabilityDeniedError || (e as { statusCode?: number })?.statusCode === 403) {
        return problem(reply, 403, 'embed_not_available', 'embed not available')
      }
      throw e
    }
  })

  // The embed host allowlist, so the client can choose between a sandboxed iframe and a plain link.
  // Public: it is operator config and holds nothing sensitive.
  app.get('/embed/providers', { config: { public: true } }, async (req) => {
    // Select this tenant's row explicitly.
    const [row] = await req.db.sql<{ embed_providers: string[] }[]>`SELECT embed_providers FROM tenant_settings WHERE tenant_id = ${req.tenant.id}`
    return { providers: row?.embed_providers ?? [] }
  })

  // Write the embed host allowlist (tenant admins only). Entries are normalised to bare lowercase
  // hostnames. A same-origin entry is harmless: the renderer turns it into a link. The old PUT is a
  // deprecated alias.
  type EmbedProvidersBody = { Body: { providers?: unknown } }
  const putEmbedProviders = async (req: FastifyRequest<EmbedProvidersBody>, reply: FastifyReply) => {
    try {
      const providers = await setEmbedProviders(req.db, app.fga, { tenantId: req.tenant.id, userId: req.user.sub, providers: req.body?.providers })
      return { providers }
    } catch (e) {
      if ((e as { statusCode?: number })?.statusCode === 403) return problem(reply, 403, 'forbidden', 'forbidden')
      throw e
    }
  }
  app.put<EmbedProvidersBody>('/admin/embed-providers', putEmbedProviders)
  app.put<EmbedProvidersBody>('/embed/providers', { preHandler: deprecatedAlias('/admin/embed-providers') }, putEmbedProviders)

  // Published content of a transcluded page (:refId) inside :pageId. The ref page is view-checked
  // itself, since a restriction on it overrides access to the host.
  app.get<{ Params: { pageId: string; refId: string } }>('/pages/:pageId/transclude/:refId', { config: { guest: 'view' } }, async (req, reply) => {
    const { subject, context } = principalForPage(req, req.params.pageId)
    const r = await resolveTranscludeRef({ db: req.db, fga: app.fga }, { principal: subject, refPageId: req.params.refId, context })
    if (r.ok) return { content: r.content }
    // denied → 404. cycle or depth → 422, which reveals only the viewable host's own structure.
    return problem(reply, r.reason === 'denied' ? 404 : 422, r.reason === 'denied' ? 'not_found' : 'transclude_unavailable', 'transclude not available', { reason: r.reason })
  })

  // Render a PlantUML fence through the configured Kroki/PlantUML endpoint. 204 means show the source.
  app.post<{ Params: { pageId: string }; Body: { source?: string; theme?: string } }>('/pages/:pageId/plantuml/render', { config: { guest: 'view' } }, async (req, reply) => {
    const { subject, context } = principalForPage(req, req.params.pageId)
    await assertPageViewable(app.fga, subject, req.params.pageId, context)
    const source = req.body?.source
    if (typeof source !== 'string' || !source.trim()) return problemFromLegacy(reply, 400, 'source is required')
    // As with mermaid: an invalid diagram shows an error, an unconfigured endpoint falls back to the
    // source, and an outage is retryable.
    const r = await renderPlantumlResult(source, { dark: req.body?.theme === 'dark' })
    if (r.kind === 'unconfigured') return reply.code(204).send()
    if (r.kind === 'invalid') return problem(reply, 422, 'invalid_diagram', 'invalid diagram', { reason: 'invalid_diagram' })
    if (r.kind === 'unavailable') return problem(reply, 503, 'renderer_unavailable', 'renderer unavailable', { reason: 'renderer_unavailable' })
    return reply.header('content-type', 'image/png').send(r.png)
  })

  // ── per-page access (manage-gated, members only) ──
  app.get<{ Params: { pageId: string }; Querystring: { cursor?: string } }>('/pages/:pageId/access', async (req) => {
    const scope = `page-access:${req.params.pageId}`
    const cursor = openCursor(req.query?.cursor, req.tenant.id, scope)
    const page = await listPageAccess(app.fga, req.db, {
      pageId: req.params.pageId, tenantId: req.tenant.id, userId: req.user.sub,
      ...(cursor ? { cursor } : {}),
    })
    return { ...page, nextCursor: sealNext(page.nextCursor, req.tenant.id, scope) }
  })

  // grantee is `user:<sub>`, `group:<id>#member`, or a groupName resolved via groupGrantee.
  app.post<{ Params: { pageId: string }; Body: { grantee?: string; groupName?: string; relation: string } }>('/pages/:pageId/access', async (req, reply) => {
    const grantee = req.body?.groupName ? groupGrantee(req.tenant.id, req.body.groupName) : (req.body?.grantee ?? '')
    await assertGranteeIsMember(req.db, grantee)
    await grantPageAccess(req.db, app.fga, app.searchDriver, {
      pageId: req.params.pageId, tenantId: req.tenant.id, userId: req.user.sub,
      grantee, relation: req.body?.relation ?? '', plan: req.tenant.plan,
    })
    return reply.code(204).send()
  })

  app.delete<{ Params: { pageId: string }; Body: { grantee?: string; groupName?: string; relation: string } }>('/pages/:pageId/access', async (req, reply) => {
    const grantee = req.body?.groupName ? groupGrantee(req.tenant.id, req.body.groupName) : (req.body?.grantee ?? '')
    try {
      const r = await revokePageAccess(req.db, app.fga, app.searchDriver, {
        pageId: req.params.pageId, tenantId: req.tenant.id, userId: req.user.sub,
        grantee, relation: req.body?.relation ?? '', plan: req.tenant.plan,
      })
      // `stillCovered` names what still grants the access after this removal.
      return reply.code(200).send({ removed: true, stillCovered: r.stillCovered })
    } catch (e) {
      // Fastify's default error shape drops custom props, so send `coveredBy` explicitly.
      const err = e as { statusCode?: number; code?: string; coveredBy?: string[]; message?: string }
      if (err.statusCode === 409 && err.code === 'still_covered') {
        return problem(reply, 409, 'still_covered', err.message ?? 'still covered', { coveredBy: err.coveredBy ?? [] })
      }
      throw e
    }
  })

  // Restrict or unrestrict a principal (manage-gated). A restricted principal gets 404 even as a
  // space viewer. Same principal forms as grants.
  app.get<{ Params: { pageId: string }; Querystring: { cursor?: string } }>('/pages/:pageId/restrict', async (req) => {
    const scope = `page-restrictions:${req.params.pageId}`
    const cursor = openCursor(req.query?.cursor, req.tenant.id, scope)
    const page = await listPageRestrictions(req.db, app.fga, {
      pageId: req.params.pageId, userId: req.user.sub, ...(cursor ? { cursor } : {}),
    })
    return { ...page, nextCursor: sealNext(page.nextCursor, req.tenant.id, scope) }
  })
  app.post<{ Params: { pageId: string }; Body: { principal?: string; groupName?: string } }>('/pages/:pageId/restrict', async (req, reply) => {
    const principal = req.body?.groupName ? groupGrantee(req.tenant.id, req.body.groupName) : (req.body?.principal ?? '')
    // Restricting a non-member would only leave a stray tuple.
    await assertGranteeIsMember(req.db, principal)
    await restrictPageAccess(req.db, app.fga, app.searchDriver, {
      pageId: req.params.pageId, tenantId: req.tenant.id, userId: req.user.sub, principal, plan: req.tenant.plan,
    })
    return reply.code(204).send()
  })
  app.delete<{ Params: { pageId: string }; Body: { principal?: string; groupName?: string } }>('/pages/:pageId/restrict', async (req, reply) => {
    const principal = req.body?.groupName ? groupGrantee(req.tenant.id, req.body.groupName) : (req.body?.principal ?? '')
    await unrestrictPageAccess(req.db, app.fga, app.searchDriver, {
      pageId: req.params.pageId, tenantId: req.tenant.id, userId: req.user.sub, principal, plan: req.tenant.plan,
    })
    return reply.code(204).send()
  })

  // Private toggle (manage-gated): POST cuts space inheritance and public access, DELETE restores
  // inheritance. Who may still see it is managed through /pages/:id/access.
  app.get<{ Params: { pageId: string } }>('/pages/:pageId/private', async (req) => {
    return isPagePrivate(req.db, app.fga, { pageId: req.params.pageId, userId: req.user.sub })
  })
  app.post<{ Params: { pageId: string } }>('/pages/:pageId/private', async (req, reply) => {
    await setPagePrivate(req.db, app.fga, app.searchDriver, {
      pageId: req.params.pageId, tenantId: req.tenant.id, userId: req.user.sub, plan: req.tenant.plan,
    })
    return reply.code(204).send()
  })
  app.delete<{ Params: { pageId: string } }>('/pages/:pageId/private', async (req, reply) => {
    await unsetPagePrivate(req.db, app.fga, app.searchDriver, {
      pageId: req.params.pageId, tenantId: req.tenant.id, userId: req.user.sub, plan: req.tenant.plan,
    })
    return reply.code(204).send()
  })
  // Freeze toggle (manage-gated). 'full' removes edit from everyone below manage, 'guests' only from
  // share-link guests. The current level is in GET /pages/:pageId (`frozen`).
  app.post<{ Params: { pageId: string }; Body: { level?: string } }>('/pages/:pageId/freeze', async (req, reply) => {
    const level = req.body?.level
    if (level !== 'full' && level !== 'guests') return problemFromLegacy(reply, 400, "level must be 'full' or 'guests'")
    await setPageFrozen(req.db, app.fga, {
      pageId: req.params.pageId, tenantId: req.tenant.id, userId: req.user.sub, level, plan: req.tenant.plan,
    })
    return reply.code(204).send()
  })
  app.delete<{ Params: { pageId: string } }>('/pages/:pageId/freeze', async (req, reply) => {
    await unsetPageFrozen(req.db, app.fga, {
      pageId: req.params.pageId, tenantId: req.tenant.id, userId: req.user.sub, plan: req.tenant.plan,
    })
    return reply.code(204).send()
  })
  // Public toggle (manage-gated). POST requires the tenant switch to be on (403 otherwise, even though
  // the UI hides it). DELETE is always allowed.
  app.get<{ Params: { pageId: string } }>('/pages/:pageId/public', async (req) => {
    // `effectivePublic` also counts a public space, so the UI can warn when the toggle is off but the
    // page is still public.
    const own = await isPagePublic(req.db, app.fga, { pageId: req.params.pageId, userId: req.user.sub })
    const effectivePublic = await check(app.fga, 'user:anonymous', 'view', { type: 'page', id: req.params.pageId })
    return { public: own, effectivePublic }
  })
  app.post<{ Params: { pageId: string } }>('/pages/:pageId/public', async (req, reply) => {
    if (!(await publicSurfaceEnabled(req.db))) throw Object.assign(new Error('public surface disabled for this tenant'), { statusCode: 403 })
    await setPagePublic(req.db, app.fga, app.searchDriver, {
      pageId: req.params.pageId, tenantId: req.tenant.id, userId: req.user.sub, plan: req.tenant.plan,
    })
    return reply.code(204).send()
  })
  app.delete<{ Params: { pageId: string } }>('/pages/:pageId/public', async (req, reply) => {
    await unsetPagePublic(req.db, app.fga, app.searchDriver, {
      pageId: req.params.pageId, tenantId: req.tenant.id, userId: req.user.sub, plan: req.tenant.plan,
    })
    return reply.code(204).send()
  })
  // The tenant-wide switch for the public site (admins only). publicPlugin enforces it at read time.
  app.get('/admin/public-settings', async (req, reply) => {
    const ok = await app.fga.check({ user: `user:${req.user.sub}`, relation: 'admin', object: `tenant:${req.tenant.id}` })
    if (!ok.allowed) return problem(reply, 403, 'admin_required', 'admin only')
    return { publicEnabled: await publicSurfaceEnabled(req.db), allowCopy: await publicCopyAllowed(req.db) }
  })
  // The same switch, read-only, for any member, so non-admin managers can see whether web publishing
  // is allowed. Guests are refused.
  app.get('/public-surface', async (req) => ({ publicEnabled: await publicSurfaceEnabled(req.db) }))
  // `allowCopy`: whether readers may copy web-published pages. Send either field, or both.
  app.put<{ Body: { enabled?: boolean; allowCopy?: boolean } }>('/admin/public-settings', async (req, reply) => {
    const ok = await app.fga.check({ user: `user:${req.user.sub}`, relation: 'admin', object: `tenant:${req.tenant.id}` })
    if (!ok.allowed) return problem(reply, 403, 'admin_required', 'admin only')
    const enabled = req.body?.enabled
    const allowCopy = req.body?.allowCopy
    if ((enabled !== undefined && typeof enabled !== 'boolean') || (allowCopy !== undefined && typeof allowCopy !== 'boolean') || (enabled === undefined && allowCopy === undefined)) {
      return problemFromLegacy(reply, 400, 'enabled (boolean) required')
    }
    if (enabled !== undefined) await setTenantPublicEnabled(req.db, req.tenant.id, enabled)
    if (allowCopy !== undefined) await setTenantPublicCopyAllowed(req.db, req.tenant.id, allowCopy)
    return { publicEnabled: await publicSurfaceEnabled(req.db), allowCopy: await publicCopyAllowed(req.db) }
  })

  // The tenant delete mode (admins only). It selects which deletion paths exist and grants nobody the right to delete.
  app.get('/admin/delete-mode', async (req) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const [row] = await req.db.sql<[{ delete_mode: string }?]>`SELECT delete_mode FROM tenant_settings LIMIT 1`
    return { deleteMode: row?.delete_mode ?? 'trash_only' }
  })
  app.put<{ Body: { deleteMode?: string } }>('/admin/delete-mode', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const v = req.body?.deleteMode
    if (!v || !(DELETE_MODES as readonly string[]).includes(v)) {
      return problemFromLegacy(reply, 400, "deleteMode ('trash_only' | 'both' | 'direct_only') required")
    }
    await req.db.sql`
      INSERT INTO tenant_settings (tenant_id, delete_mode) VALUES (${req.tenant.id}, ${v})
      ON CONFLICT (tenant_id) DO UPDATE SET delete_mode = ${v}, updated_at = now()`
    return { deleteMode: v }
  })

  // The workspace fallback language, used when a member has not chosen one (read by
  // tenantDefaultLang() in auth/session.ts). NULL means no choice yet, which resolves to 'en'.
  app.get('/admin/default-lang', async (req) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const [row] = await req.db.sql<[{ default_lang: string | null }?]>`SELECT default_lang FROM tenant_settings LIMIT 1`
    return { defaultLang: isKnownLang(row?.default_lang) ? row!.default_lang : null }
  })
  app.put<{ Body: { defaultLang?: string | null } }>('/admin/default-lang', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const v = req.body?.defaultLang ?? null
    if (v !== null && !isKnownLang(v)) {
      return problemFromLegacy(reply, 400, `defaultLang (${LANGS.join(' | ')} | null) required`)
    }
    await req.db.sql`
      INSERT INTO tenant_settings (tenant_id, default_lang) VALUES (${req.tenant.id}, ${v})
      ON CONFLICT (tenant_id) DO UPDATE SET default_lang = ${v}, updated_at = now()`
    return { defaultLang: v }
  })
}
