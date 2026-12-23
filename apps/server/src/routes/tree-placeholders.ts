import { randomUUID } from 'node:crypto'
import type IORedis from 'ioredis'
import type { OpenFgaClient } from '@openfga/sdk'
import { filterAuthorized, currentAuthzScope } from '@wikistead/authz'
import type { TenantDb } from '../db/index.js'
import { groupGrantee } from '../auth/group-sync.js'
import type { PlaceholderCursorScope } from './tree-placeholders-cursor.js'
import { encodePlaceholderStatePointer, decodePlaceholderStatePointer, deletePlaceholderStatePointer } from './tree-placeholders-pointer.js'

// A page the user can see under a parent they cannot see is shown in the tree behind an unnamed
// placeholder. Otherwise it could not be placed at all, since branches are joined by parentId and
// the invisible parent is absent.
//
// A placeholder is an opaque token, the id of its nearest visible ancestor, an optional parent
// token (invisible chains nest) and the visible pages under it. It carries nothing about the
// invisible page (no id, title, position or child count) and cannot be expanded through the
// branch route. The whole chain is included in the same response.
//
// When a call runs out of budget it returns what it found plus a `placeholderCursor`, and a follow-up
// call with that cursor resumes the same walk, like `nextCursor` for a branch's direct children.

/**
 * Budget shared by both paths, counted in nodes examined (rows walked plus checks).
 * Path 2's cost follows the invisible subtree under the branch, and results cannot be paged
 * (placeholders have no id), so without a budget a draft folder with hundreds of published
 * children would return them all at once. Running out yields a resumable cursor, never a short
 * answer that looks complete.
 */
export const PLACEHOLDER_NODE_MAX = 200

/**
 * Direct-grant relations that make a page viewable: the positive arms of `viewable` in model.fga
 * (not `restricted` or `trashed`). `manage_direct` matters because a page's creator holds it.
 * A test compares this list against the model.
 */
export const TREE_VIEW_LEAVES = [
  'view_direct', 'comment_direct', 'edit_direct', 'manage_direct', 'delete_direct',
  'share_direct', 'settings_direct', 'publish_direct', 'moderate',
] as const

export interface PlaceholderNode {
  /** opaque, minted per response (an id would be replayable elsewhere) */
  token: string
  /** the nearest visible ancestor's page id, or null when the chain reaches the branch root */
  under: string | null
  /** the enclosing placeholder's token, when the invisible chain is more than one node deep */
  parentToken: string | null
  /** the visible pages directly under this invisible node, which open normally */
  pages: TreePage[]
}

/** The tree's page shape (pages.ts owns the real one, and this module never reads content). */
export interface TreePage { id: string; [k: string]: unknown }

export interface PlaceholderOk {
  status: 'ok'
  placeholders: PlaceholderNode[]
  /** Present when the budget ran out before the walk finished: an opaque cursor for a follow-up
   * call. Absent once nothing remains to explore. */
  placeholderCursor?: string
}

/** `args.cursor` was given but its Valkey record is gone (expiry, eviction, restart). Different
 * from no cursor, which is `'ok'` with an empty starting state. Callers recover within the request
 * (`branchPlaceholders`/`listPagesGuestBounded` in `pages.ts`) instead of returning an error. */
export interface PlaceholderExpired {
  status: 'expired'
}

export type PlaceholderResult = PlaceholderOk | PlaceholderExpired

interface Ctx {
  db: TenantDb
  fga: OpenFgaClient
  spaceId: string
  subject: string
  context?: { current_time: string } | undefined
  toPage: (row: Record<string, unknown>) => TreePage
  budget: { left: number }
  /** internal: one node per invisible page across both paths, so neither draws it twice */
  byInvisibleId: Map<string, PlaceholderNode>
  out: PlaceholderNode[]
}

const PAGE_COLUMNS = (db: TenantDb) => db.sql`
  p.id, p.tenant_id, p.space_id, p.parent_id, p.title, p.position, p.created_at, p.updated_at,
  p.has_unpublished_changes, (p.published_at IS NOT NULL) AS published, p.task_done, p.task_total, p.icon`

async function viewChecked(ctx: Ctx, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set()
  ctx.budget.left -= ids.length
  return new Set(await filterAuthorized(ctx.fga, ctx.subject, 'view', ids, ctx.context))
}

function nodeFor(ctx: Ctx, invisibleId: string, under: string | null, parentToken: string | null): PlaceholderNode {
  const had = ctx.byInvisibleId.get(invisibleId)
  if (had) return had
  const node: PlaceholderNode = { token: randomUUID(), under, parentToken, pages: [] }
  ctx.byInvisibleId.set(invisibleId, node)
  ctx.out.push(node)
  return node
}

/**
 * A page under a placeholder must not expose its parent id, which is the invisible page's id.
 * Its placement is the placeholder, so the field is null.
 */
function placedPage(ctx: Ctx, row: Record<string, unknown>): TreePage {
  return { ...ctx.toPage(row), parentId: null }
}

/** A node queued for path 2. `path` is the chain of invisible ancestor ids between the branch
 * root and `invisibleId` (both excluded), so a resumed call with fresh anchor tokens can rebuild
 * the right parent anchor via `ensureChain`. */
interface Frontier { invisibleId: string; path: string[] }

/**
 * Path 2: descend from the branch through invisible pages, stopping at the first visible
 * descendants. Seeds are the branch's children the user cannot view. Asking "is anything visible
 * under here" (a broader question than why this page is hidden) covers drafts, private and restricted pages alike.
 *
 * Uses an explicit stack instead of recursion so a paused walk's remaining work is serializable.
 * An anchor is created only when something visible is found under it, so a fully invisible
 * subtree leaves no trace. Each page is examined and reported at most once across all calls. Only
 * anchor tokens may be re-minted, which is harmless since anchors carry no identifying field.
 */
function descendAll(ctx: Ctx, branchParentId: string | null, stack: Frontier[]): Promise<Frontier[]> {
  const ensureChain = (path: string[], invisibleId: string): PlaceholderNode => {
    let under: string | null = branchParentId
    let parentToken: string | null = null
    for (const ancestor of path) {
      const node = nodeFor(ctx, ancestor, parentToken === null ? under : null, parentToken)
      parentToken = node.token
      under = null
    }
    return nodeFor(ctx, invisibleId, parentToken === null ? under : null, parentToken)
  }

  return (async () => {
    while (stack.length) {
      if (ctx.budget.left <= 0) return stack // leftover frontier, from which the caller mints a cursor
      const item = stack.pop()!
      ctx.budget.left -= 1 // this node, examined
      const rows = await ctx.db.sql<Record<string, unknown>[]>`
        SELECT ${PAGE_COLUMNS(ctx.db)}
        FROM pages p JOIN spaces s ON s.id = p.space_id
        WHERE p.parent_id = ${item.invisibleId} AND p.space_id = ${ctx.spaceId} AND p.deleted_at IS NULL
          AND (s.home_page_id IS NULL OR p.id != s.home_page_id)
        ORDER BY p.position, p.created_at
      `
      const visible = await viewChecked(ctx, rows.map((r) => r.id as string))
      const visibleRows = rows.filter((r) => visible.has(r.id as string))
      const invisibleRows = rows.filter((r) => !visible.has(r.id as string))
      if (visibleRows.length) {
        const node = ensureChain(item.path, item.invisibleId)
        for (const r of visibleRows) {
          const pg = placedPage(ctx, r)
          if (!node.pages.some((p) => p.id === pg.id)) node.pages.push(pg)
        }
      }
      // Push in reverse so the first invisible child (by position) is popped next.
      for (let i = invisibleRows.length - 1; i >= 0; i--) {
        const r = invisibleRows[i]!
        stack.push({ invisibleId: r.id as string, path: [...item.path, item.invisibleId] })
      }
    }
    return [] // fully resolved
  })()
}

/**
 * Path 1: the user's own grants (and their groups'), resolved relative to one branch. Cost
 * follows what they were granted. Runs first so its cheap, precise results are not crowded out
 * by path 2.
 *
 * Two resumable phases: `roster` reads each principal's direct-grant tuples page by page, and
 * `candidates` resolves each collected candidate's ancestor chain. Candidates are a set and are
 * resolved once each in order, and a resumed call gets only the remainder.
 */
export type GrantsPathState =
  | { phase: 'roster'; principalIndex: number; cursor?: string; candidates: string[] }
  | { phase: 'candidates'; remaining: string[] }

async function resolveCandidates(ctx: Ctx, branchParentId: string | null, list: string[]): Promise<GrantsPathState | undefined> {
  for (let i = 0; i < list.length; i++) {
    if (ctx.budget.left <= 0) return { phase: 'candidates', remaining: list.slice(i) }
    ctx.budget.left -= 1
    const id = list[i]!
    // The FGA store spans tenants and spaces, so these ids prove nothing about tenancy. The CTE in
    // the tenant transaction, filtered on space_id, decides which belong here.
    const chain = await ctx.db.sql<{ id: string; parent_id: string | null; depth: number }[]>`
      WITH RECURSIVE anc AS (
        SELECT p.id, p.parent_id, 0 AS depth FROM pages p
          JOIN spaces s ON s.id = p.space_id
         WHERE p.id = ${id} AND p.space_id = ${ctx.spaceId} AND p.deleted_at IS NULL
           AND (s.home_page_id IS NULL OR p.id != s.home_page_id)
        UNION ALL
        SELECT p.id, p.parent_id, anc.depth + 1 FROM pages p
          JOIN anc ON p.id = anc.parent_id
         WHERE p.space_id = ${ctx.spaceId} AND p.deleted_at IS NULL AND anc.depth < 12
      )
      SELECT id, parent_id, depth FROM anc ORDER BY depth DESC
    `
    if (!chain.length) continue // another space, trashed, or the space home: outside this tree
    const ids = chain.map((r) => r.id)
    const visible = await viewChecked(ctx, ids)
    const candidateId = ids[ids.length - 1]!
    if (!visible.has(candidateId)) continue // a candidate is not a placement
    let nearestVisible: string | null = null
    let runStart = 0
    for (let j = ids.length - 2; j >= 0; j--) {
      if (visible.has(ids[j]!)) { nearestVisible = ids[j]!; runStart = j + 1; break }
    }
    const invisibleRun = ids.slice(runStart, ids.length - 1)
    if (!invisibleRun.length) continue // normally placed, so the branch read already carries it
    if (nearestVisible !== branchParentId) continue
    let parentToken: string | null = null
    let under: string | null = nearestVisible
    let node: PlaceholderNode | null = null
    for (const inv of invisibleRun) {
      node = nodeFor(ctx, inv, parentToken === null ? under : null, parentToken)
      parentToken = node.token
      under = null
    }
    const row = await ctx.db.sql<Record<string, unknown>[]>`
      SELECT ${PAGE_COLUMNS(ctx.db)} FROM pages p WHERE p.id = ${candidateId}`
    if (row[0] && node && !node.pages.some((pg) => pg.id === candidateId)) node.pages.push(placedPage(ctx, row[0]))
  }
  return undefined
}

async function grantsPath(
  ctx: Ctx,
  branchParentId: string | null,
  principals: string[],
  resume: GrantsPathState | undefined,
): Promise<GrantsPathState | undefined> {
  if (resume?.phase === 'candidates') return resolveCandidates(ctx, branchParentId, resume.remaining)

  const candidates = new Set<string>(resume?.candidates ?? [])
  const startIndex = resume?.principalIndex ?? 0
  let carriedCursor = resume?.cursor
  for (let pi = startIndex; pi < principals.length; pi++) {
    const principal = principals[pi]!
    // Read and charge page by page. A space creator holds manage_direct on everything, so reading
    // all tuples first could take dozens of round trips before the budget is checked.
    let cursor: string | undefined = pi === startIndex ? carriedCursor : undefined
    carriedCursor = undefined
    do {
      if (ctx.budget.left <= 0) return { phase: 'roster', principalIndex: pi, cursor, candidates: [...candidates] }
      ctx.budget.left -= 1
      const res = await ctx.fga.read({ user: principal, object: 'page:' },
        { pageSize: 50, ...(cursor ? { continuationToken: cursor } : {}) })
      for (const t of res.tuples ?? []) {
        const k = t.key
        if (k?.relation && k.object && (TREE_VIEW_LEAVES as readonly string[]).includes(k.relation)) {
          candidates.add(k.object.slice('page:'.length))
        }
      }
      cursor = res.continuation_token || undefined
    } while (cursor)
  }
  if (!candidates.size) return undefined
  return resolveCandidates(ctx, branchParentId, [...candidates])
}

/** What a follow-up request sends. The branch comes from the usual `parent` query param, and
 * `decodePlaceholderCursor` rejects a cursor whose scope doesn't match it. */
interface PlaceholderWalkState {
  grantsPath?: GrantsPathState // present only while path 1 has not yet finished
  frontier: Frontier[] // path 2's remaining work, empty once path 2 has nothing left either
}

/**
 * Resolve the placeholders for one branch.
 *
 * `invisibleChildIds` are path 2's seeds, already checked by the branch read. `groups` are group
 * names. Principal ids are derived with `groupGrantee`, as the sync does (reading
 * `group:<name>#member` would return nothing).
 *
 * Only resolved when the authz scope has no restriction. A confined API key is a `user:` principal
 * whose confinement is not applied by the tuple read or the SQL walk, so a restricted scope gets
 * no placeholders. share_link subjects never resolve. Checked on every call, including resumed ones.
 */
export async function resolveTreePlaceholders(
  valkey: IORedis,
  db: TenantDb,
  fga: OpenFgaClient,
  args: {
    spaceId: string
    tenantId: string
    branchParentId: string | null
    subject: string
    groups: string[]
    invisibleChildIds: string[]
    context?: { current_time: string } | undefined
    toPage: (row: Record<string, unknown>) => TreePage
    budget?: { left: number }
    /** The previous call's `placeholderCursor`, verbatim, or undefined to start fresh. */
    cursor?: string
  },
): Promise<PlaceholderResult> {
  if (!args.subject.startsWith('user:')) return { status: 'ok', placeholders: [] }
  // `currentAuthzScope`, not `authzScopeForCheck`: with no scope (unit tests, the CLI) there is no
  // confinement, and within one, any restriction stops here. The server always sets a scope.
  const scope = currentAuthzScope()
  if (scope?.restriction) return { status: 'ok', placeholders: [] }

  const cursorScope: PlaceholderCursorScope = {
    tenantId: args.tenantId, subject: args.subject, spaceId: args.spaceId, branchParentId: args.branchParentId,
  }
  // A cursor that was given but did not decode is `'expired'`, unlike no cursor at all.
  const resumed = args.cursor
    ? await decodePlaceholderStatePointer<PlaceholderWalkState>(valkey, args.cursor, cursorScope)
    : undefined
  if (args.cursor && !resumed) return { status: 'expired' }

  const ctx: Ctx = {
    db, fga, spaceId: args.spaceId, subject: args.subject, context: args.context, toPage: args.toPage,
    budget: args.budget ?? { left: PLACEHOLDER_NODE_MAX },
    byInvisibleId: new Map(), out: [],
  }
  const principals = [args.subject, ...args.groups.map((g) => groupGrantee(args.tenantId, g))]

  let grantsState: GrantsPathState | undefined
  let frontier: Frontier[]
  if (resumed) {
    frontier = resumed.frontier
    if (resumed.grantsPath) {
      grantsState = await grantsPath(ctx, args.branchParentId, principals, resumed.grantsPath)
      if (!grantsState) frontier = args.invisibleChildIds.map((id) => ({ invisibleId: id, path: [] }))
    }
  } else {
    grantsState = await grantsPath(ctx, args.branchParentId, principals, undefined)
    frontier = args.invisibleChildIds.map((id) => ({ invisibleId: id, path: [] }))
  }

  if (!grantsState) frontier = await descendAll(ctx, args.branchParentId, frontier)

  if (!grantsState && frontier.length === 0) {
    // Delete a resumed walk's record when it completes instead of waiting for the TTL.
    if (args.cursor) await deletePlaceholderStatePointer(valkey, args.cursor)
    return { status: 'ok', placeholders: ctx.out }
  }
  // Not caught: see `encodePlaceholderStatePointer` for why a write failure must not be swallowed.
  const placeholderCursor = await encodePlaceholderStatePointer<PlaceholderWalkState>(
    valkey, { ...(grantsState ? { grantsPath: grantsState } : {}), frontier }, cursorScope, args.cursor,
  )
  return { status: 'ok', placeholders: ctx.out, placeholderCursor }
}

/**
 * Path 2 only, for a guest's whole-space walk. `resolveTreePlaceholders` rejects non-`user:`
 * subjects because path 1 reads direct grants, which a `share_link:` subject never has. Path 2
 * only calls `filterAuthorized`, so it works for any subject.
 *
 * Returns the same `PlaceholderNode` grouping as for members. Flattening would put pages from
 * inside a hidden folder at the top level in an order nobody could make sense of.
 *
 * Revealing "there is a node here you cannot view" is acceptable for share links on the same
 * grounds as for members: the anchor carries no field of the invisible page and cannot be
 * expanded or targeted at a named id.
 */
export async function resolveGuestPlaceholders(
  valkey: IORedis,
  db: TenantDb,
  fga: OpenFgaClient,
  args: {
    spaceId: string
    /** the visible parent whose branch read produced these seeds (the anchors' `under`) */
    branchParentId: string | null
    subject: string
    invisibleChildIds: string[]
    context?: { current_time: string } | undefined
    toPage: (row: Record<string, unknown>) => TreePage
    budget: { left: number }
    /** Opaque, from a prior call's `placeholderCursor` (see `resolveTreePlaceholders`). */
    cursor?: string
    /** required to bind and verify the cursor: the guest walk's tenant and real space id. */
    tenantId: string
  },
): Promise<PlaceholderResult> {
  // Same check as the member path. Guest requests carry no restriction today (only API-key scoped
  // requests do), but a confined caller is still refused.
  const scope = currentAuthzScope()
  if (scope?.restriction) return { status: 'ok', placeholders: [] }
  const cursorScope: PlaceholderCursorScope = {
    tenantId: args.tenantId, subject: args.subject, spaceId: args.spaceId, branchParentId: args.branchParentId,
  }
  // A cursor that was given but did not decode is `'expired'`. The caller
  // (`listPagesGuestBounded` in `pages.ts`) handles it with a narrower re-walk. Starting
  // over would re-report subtrees it already returned.
  const resumed = args.cursor
    ? await decodePlaceholderStatePointer<{ frontier: Frontier[] }>(valkey, args.cursor, cursorScope)
    : undefined
  if (args.cursor && !resumed) return { status: 'expired' }
  const ctx: Ctx = {
    db, fga, spaceId: args.spaceId, subject: args.subject, context: args.context, toPage: args.toPage,
    budget: args.budget, byInvisibleId: new Map(), out: [],
  }
  const seedFrontier = resumed?.frontier ?? args.invisibleChildIds.map((id) => ({ invisibleId: id, path: [] }))
  const frontier = await descendAll(ctx, args.branchParentId, seedFrontier)
  if (frontier.length === 0) {
    if (args.cursor) await deletePlaceholderStatePointer(valkey, args.cursor)
    return { status: 'ok', placeholders: ctx.out }
  }
  const placeholderCursor = await encodePlaceholderStatePointer(valkey, { frontier }, cursorScope, args.cursor)
  return { status: 'ok', placeholders: ctx.out, placeholderCursor }
}
