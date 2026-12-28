// Public render routes, no authentication required. They serve the published version
// (pages.published_md), never the live draft. Anonymous visitors are not admitted to collaboration
// rooms. The collab WebSocket is a separate path.
import { createHash } from 'node:crypto'
import type { Sql } from 'postgres'
import type { FastifyInstance } from 'fastify'
import { fgaClient, checkRelation, filterAuthorized } from '@wikistead/authz'
import { withTenantTx, acquireTenantDb } from '../db/index.js'
import { resolveTenantFromHost, loadTenant } from '../tenant.js'
import { substituteListSnapshots, confirmListSnapshotForAnon, LIST_OBJECTS_TRUNCATION_FLOOR, type ListSnapshot } from './pages.js'
import { downloadAttachment, inlineAttachment } from './attachments.js'
import { resolveTranscludeRef } from '../transclude-resolve.js'
import { renderPlantuml } from '../plantuml-render.js'
import { bumpRateBucket, API_RATE_LIMIT_WINDOW_S } from '../rate-limit.js'
import { pool } from '../db/pool.js'
import { collectPageViewEvent } from '../analytics/sink.js'
import { problem, problemFromLegacy, tooManyRequests } from '../problem.js'
import { openCursor, sealNext } from '../pagination-cursor.js'
import { publicCopyEnabled, accountSignInUrl } from './public-copy.js'

// noindex is the page's own flag OR'd with its space's flag.
export interface PublicPageRow { id: string; title: string; published_md: string | null; noindex: boolean; published_query_snapshot: string | null; space_id: string; space_name: string; space_icon_key: string | null; published_at: Date }

// Anonymous principal for FGA checks. It has no memberships or grants, so it can view a page only via
// a `user:*` wildcard grant on the page or a public space. (`user:*` appears in grant tuples,
// `user:anonymous` in check calls.)
const ANON = 'user:anonymous'

// ── helpers ───────────────────────────────────────────────────────────────

export async function resolveTenantForRequest(host: string) {
  const { slug, domain } = resolveTenantFromHost(host)
  return loadTenant(slug, domain)
}

// Tenant publication switch: the whole anonymous public surface is off unless an admin turned it on
// (tenant_settings.public_enabled, default false). When off every public route returns the same 404,
// without touching any grant or index, so turning it back on restores every public page.
export async function tenantPublicEnabled(tenantId: string): Promise<boolean> {
  return withTenantTx(tenantId, async (tx) => {
    const [r] = await tx<{ public_enabled: boolean }[]>`SELECT public_enabled FROM tenant_settings WHERE tenant_id = ${tenantId}`
    return r?.public_enabled === true
  }) as Promise<boolean>
}

// Read a page under RLS. Anonymous access never bypasses tenant isolation. A page can carry the public
// grant yet be unpublished (a draft toggled public), so every public read also requires
// `published_at IS NOT NULL`. Trashed pages are excluded here too, as a second layer behind FGA's
// `trashed` marker.
export async function loadPublicPage(tenantId: string, pageId: string): Promise<PublicPageRow | null> {
  return withTenantTx(tenantId, async (tx) => {
    const [r] = await tx<PublicPageRow[]>`
      SELECT p.id, p.title, p.published_md, (p.noindex OR s.noindex) AS noindex, p.published_query_snapshot, p.published_at,
             s.id AS space_id, s.name AS space_name, ss.icon_image_key AS space_icon_key
      FROM pages p JOIN spaces s ON s.id = p.space_id
      LEFT JOIN space_settings ss ON ss.space_id = s.id
      WHERE p.id = ${pageId} AND p.published_at IS NOT NULL AND p.deleted_at IS NULL
    `
    return r ?? null
  }) as Promise<PublicPageRow | null>
}

// Public child tree. Every node is checked individually as anonymous, and a non-public node is never
// descended into, so private subtrees are excluded. Positions are not exposed, so an omitted sibling
// cannot be inferred from a gap. Depth and fan-out are bounded.
export interface PublicChild { id: string; title: string; children: PublicChild[] }
const MAX_TREE_DEPTH = 6
const MAX_CHILDREN_PER_NODE = 200

async function loadDirectChildren(tenantId: string, parentId: string): Promise<{ id: string; title: string }[]> {
  return withTenantTx(tenantId, async (tx) => {
    return tx<{ id: string; title: string }[]>`
      SELECT id, title FROM pages WHERE parent_id = ${parentId}
        AND published_at IS NOT NULL
      ORDER BY position, created_at LIMIT ${MAX_CHILDREN_PER_NODE}
    `
  }) as Promise<{ id: string; title: string }[]>
}

// Recursively collect the public descendants of `parentId`, skipping (and not descending into) any
// child that is not anonymously viewable.
export async function loadPublicChildTree(
  tenantId: string,
  parentId: string,
  depth: number = MAX_TREE_DEPTH,
): Promise<PublicChild[]> {
  if (depth <= 0) return []
  const kids = await loadDirectChildren(tenantId, parentId)
  const out: PublicChild[] = []
  for (const k of kids) {
    const ok = await checkRelation(fgaClient, ANON, 'view', { type: 'page', id: k.id })
    if (!ok) continue
    out.push({ id: k.id, title: k.title, children: await loadPublicChildTree(tenantId, k.id, depth - 1) })
  }
  return out
}

// Top-level published pages of a space. The caller checks each one before it enters the tree.
async function loadPublicSpaceRoots(tenantId: string, spaceId: string): Promise<{ id: string; title: string }[]> {
  return withTenantTx(tenantId, async (tx) => {
    return tx<{ id: string; title: string }[]>`
      SELECT p.id, p.title FROM pages p JOIN spaces s ON s.id = p.space_id
      WHERE p.space_id = ${spaceId} AND p.parent_id IS NULL
        AND p.published_at IS NOT NULL
        -- the home renders at the public space root too — skip it in the tree.
        AND (s.home_page_id IS NULL OR p.id != s.home_page_id)
      ORDER BY p.position, p.created_at LIMIT ${MAX_CHILDREN_PER_NODE}
    `
  }) as Promise<{ id: string; title: string }[]>
}

/** How many children one public branch response may carry. */
export const PUBLIC_BRANCH_LIMIT = 100

/**
 * One branch of the public tree: the children of one parent, bounded and keyset-paged. Unlike the
 * whole-tree route it has no depth limit, since deep pages are reached by expanding.
 *
 * The caller is anonymous and supplies the parent id, so the parent itself must be checked.
 * Otherwise a caller could list the children of a hidden node directly. Every refusal is one 404.
 *
 * The cursor is a row id whose position is resolved per request: `position` is user-controlled and a
 * sibling renumber would make a literal position cursor skip rows.
 */
export async function listPublicBranch(
  tenantId: string,
  args: { spaceId: string; parentId: string | null; cursor?: string; limit?: number },
): Promise<{ pages: { id: string; title: string; hasChildren?: boolean }[]; nextCursor: string | null; restarted: boolean }> {
  const notFound = () => Object.assign(new Error('not found'), { statusCode: 404 })
  const limit = Math.min(500, Math.max(1, args.limit ?? PUBLIC_BRANCH_LIMIT))

  if (args.parentId !== null) {
    // The parent must be in this space, published, and publicly viewable.
    const parentId = args.parentId
    const row = (await withTenantTx(tenantId, async (tx) => {
      const [r] = await tx<{ id: string }[]>`
        SELECT p.id FROM pages p
         WHERE p.id = ${parentId} AND p.space_id = ${args.spaceId}
           AND p.published_at IS NOT NULL AND p.deleted_at IS NULL`
      return r ?? null
    })) as { id: string } | null
    if (!row) throw notFound()
    if (!(await checkRelation(fgaClient, ANON, 'view', { type: 'page', id: parentId }))) throw notFound()
  }

  // Resolve the anchor to its current place, and restart the branch if the anchor vanished. The timestamp is
  // passed as an epoch because the driver drops microseconds, and sibling rows can be microseconds apart.
  let anchor: { position: number; at: string } | null = null
  let restarted = false
  if (args.cursor) {
    const cursor = args.cursor
    const row = (await withTenantTx(tenantId, async (tx) => {
      const [r] = await tx<{ position: number; at: string }[]>`
        SELECT position, extract(epoch from created_at)::text AS at FROM pages
         WHERE id = ${cursor} AND space_id = ${args.spaceId} AND deleted_at IS NULL`
      return r ?? null
    })) as { position: number; at: string } | null
    if (row) anchor = row
    else restarted = true
  }

  const parent = args.parentId
  const rows = (await withTenantTx(tenantId, async (tx) => {
    return tx<{ id: string; title: string }[]>`
      SELECT p.id, p.title FROM pages p JOIN spaces s ON s.id = p.space_id
       WHERE p.space_id = ${args.spaceId} AND p.deleted_at IS NULL
         AND p.published_at IS NOT NULL
         -- the home renders at the public space root — never inside the tree. A
         -- predicate on every row, not a root-only filter.
         AND (s.home_page_id IS NULL OR p.id != s.home_page_id)
         AND ${parent === null ? tx`p.parent_id IS NULL` : tx`p.parent_id = ${parent}`}
         ${anchor ? tx`AND (p.position, p.created_at) > (${anchor.position}, to_timestamp(${anchor.at}::numeric))` : tx``}
       ORDER BY p.position, p.created_at
       LIMIT ${limit + 1}
    `
  })) as { id: string; title: string }[]

  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  // The cursor is the last SQL row even when that row is hidden: the anonymous check below drops rows, and
  // resuming from the filtered result could make later rows unreachable.
  const lastRow = page[page.length - 1]
  const nextCursor = hasMore && lastRow ? lastRow.id : null

  // Every node is checked individually, and a non-public child is simply absent. For the expand chevron,
  // the first few children of each row are checked the same way, so a row with only non-public
  // children reads as having none.
  const kids = page.length
    ? ((await withTenantTx(tenantId, async (tx) => {
        return tx<{ id: string; parent_id: string }[]>`
          SELECT id, parent_id FROM (
            SELECT p.id, p.parent_id,
                   ROW_NUMBER() OVER (PARTITION BY p.parent_id ORDER BY p.position, p.created_at) AS rn
            FROM pages p JOIN spaces s ON s.id = p.space_id
            WHERE p.parent_id = ANY(${page.map((r) => r.id)}) AND p.space_id = ${args.spaceId}
              AND p.deleted_at IS NULL AND p.published_at IS NOT NULL
              AND (s.home_page_id IS NULL OR p.id != s.home_page_id)
          ) x WHERE rn <= 3`
      })) as { id: string; parent_id: string }[])
    : []
  const expandable = new Set<string>()
  for (const k of kids) {
    if (expandable.has(k.parent_id)) continue
    if (await checkRelation(fgaClient, ANON, 'view', { type: 'page', id: k.id })) expandable.add(k.parent_id)
  }
  const out: { id: string; title: string; hasChildren: boolean }[] = []
  for (const r of page) {
    if (await checkRelation(fgaClient, ANON, 'view', { type: 'page', id: r.id })) {
      out.push({ ...r, hasChildren: expandable.has(r.id) })
    }
  }
  return { pages: out, nextCursor, restarted }
}

// ── public resource gates ─────────────────────────────────────────────────
//
// Every /public/* resource route runs the same gate before touching bytes: tenant from Host, the
// public switch, anonymous `view` on the owning page, and `published_at IS NOT NULL`. The last one is
// required because the direct `user:*` toggle does not imply published, so `view` alone would expose
// a public-toggled draft's resources. Any failure is the same 404. Returns the tenant, or null.
async function publicResourceGate(host: string, pageId: string): Promise<Awaited<ReturnType<typeof resolveTenantForRequest>>> {
  const tenant = await resolveTenantForRequest(host)
  if (!tenant) return null
  if (!(await tenantPublicEnabled(tenant.id))) return null
  if (!(await checkRelation(fgaClient, ANON, 'view', { type: 'page', id: pageId }))) return null
  const rows = await withTenantTx(tenant.id, async (tx) =>
    tx<{ id: string }[]>`SELECT id FROM pages WHERE id = ${pageId} AND published_at IS NOT NULL`) as { id: string }[]
  if (!rows.length) return null
  return tenant
}

// Extract the ```plantuml fence bodies from a published body. The anonymous render route only accepts
// sources from this set, refusing anything else before the Kroki fetch (an amplification guard).
// Accepts longer fences and an info-string tail. Normalization matches the route's hash.
export function extractPlantumlFences(md: string): string[] {
  const out: string[] = []
  const lines = md.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const open = /^(`{3,})\s*plantuml\b/.exec(lines[i]!)
    if (!open) continue
    const fence = open[1]!
    const body: string[] = []
    let closed = false
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j]!.startsWith(fence) && lines[j]!.trim() === fence) { i = j; closed = true; break }
      body.push(lines[j]!)
    }
    if (closed) out.push(body.join('\n'))
  }
  return out
}
const normalizeUml = (s: string) => s.replace(/\r/g, '').trimEnd()

// Limits for the anonymous render route: the cache absorbs repeat views, and misses are rate-limited
// per tenant and per client IP (IP keying is appropriate on this unauthenticated surface).
const PUBLIC_RENDER_TENANT_MAX = 120
const PUBLIC_RENDER_IP_MAX = 30
const PUBLIC_RENDER_CACHE_TTL_S = 600

// ListObjects truncates silently at the server's max results and spans the whole shared store, so once
// all tenants' public pages together pass that ceiling a plain listing would drop pages arbitrarily. A
// response at the ceiling is therefore treated as possibly incomplete: this tenant's published pages
// are read from the RLS-scoped database as candidates and each is confirmed with an anonymous check,
// which is the only authz gate on that branch. Below the ceiling the ListObjects set is complete and
// is used directly.
//
// Results are windowed by keyset on `(created_at, id)` DESC. The id breaks ties between pages created
// in the same instant, and OFFSET is avoided because publishing mid-walk would shift later rows. The
// confirm step can under-fill a window, so the cursor advances past the last candidate examined,
// which may be later than the last one returned. A short page does not mean the end. Only a null cursor does.
export type PublicListRow = { id: string; title: string; created_at: string | Date; cursor_at?: string }
/**
 * `createdAt` is an epoch numeric as a string: `created_at` has microsecond
 * precision, and a millisecond ISO cursor would skip rows on this DESC walk.
 */
export type PublicPageWindow = { limit: number; after: { createdAt: string; id: string } | null }

export const PUBLIC_PAGES_LIMIT = 100
export const PUBLIC_PAGES_MAX = 500
/** Over-fetch factor for the confirm branch, so a window whose candidates are mostly rejected still fills. */
const CONFIRM_OVER_FETCH = 2
/** How many such windows one request may examine. Past this the response comes back short. */
const CONFIRM_MAX_WINDOWS = 3

// Epoch numeric from SQL (`extract(epoch …)`) so nothing rounds it, whereas `toISOString()` stops at
// milliseconds and would skip rows created within the truncated interval. The fallback keeps older
// cursors readable.
/** The instant a cursor is built from, at full precision. */
const cursorAtOf = (r: PublicListRow): string =>
  r.cursor_at ?? String(new Date(r.created_at).getTime() / 1000)

export const encodePublicCursor = (r: PublicListRow): string =>
  `${cursorAtOf(r)}|${r.id}`

export function decodePublicCursor(c: string | undefined): { createdAt: string; id: string } | null {
  if (!c) return null
  const at = c.indexOf('|')
  if (at <= 0) return null
  const createdAt = c.slice(0, at)
  const id = c.slice(at + 1)
  // Older cursors carried an ISO string. Date.parse still accepts it and it is converted.
  const asNumber = Number(createdAt)
  if (Number.isFinite(asNumber)) return { createdAt: String(asNumber), id }
  const parsed = Date.parse(createdAt)
  if (Number.isNaN(parsed)) return null
  return { createdAt: String(parsed / 1000), id }
}

/**
 * The two windowed reads behind the listing, as a function so tests with a real database can run the SQL.
 */
export function publicPageLoaders(tenantId: string) {
  const window = (tx: Sql, win: PublicPageWindow) =>
    win.after
      // `pages.id` is TEXT, not uuid: a `::uuid` cast here makes cursor requests fail with
      // "operator does not exist: text < uuid".
      ? tx`AND (created_at, id) < (to_timestamp(${win.after.createdAt}::numeric), ${win.after.id})`
      : tx``
  return {
    // list_objects returns public page ids across the whole shared store. The RLS-scoped query narrows
    // them to this tenant.
    loadByIds: async (ids: string[], win: PublicPageWindow) => await withTenantTx(tenantId, async (tx) => {
      return tx<PublicListRow[]>`
        SELECT id, title, created_at, extract(epoch from created_at)::text AS cursor_at FROM pages
        WHERE id = ANY(${ids})
          AND published_at IS NOT NULL
          ${window(tx, win)}
        ORDER BY created_at DESC, id DESC
        LIMIT ${win.limit}
      `
    }) as PublicListRow[],
    loadPublishedCandidates: async (win: PublicPageWindow) => await withTenantTx(tenantId, async (tx) => {
      return tx<PublicListRow[]>`
        SELECT id, title, created_at, extract(epoch from created_at)::text AS cursor_at FROM pages
        WHERE published_at IS NOT NULL AND deleted_at IS NULL
          ${window(tx, win)}
        ORDER BY created_at DESC, id DESC
        LIMIT ${win.limit}
      `
    }) as PublicListRow[],
  }
}

export async function listPublicPages(
  fga: typeof fgaClient,
  load: {
    loadByIds: (ids: string[], win: PublicPageWindow) => Promise<PublicListRow[]>
    loadPublishedCandidates: (win: PublicPageWindow) => Promise<PublicListRow[]>
  },
  opts: { limit?: number; cursor?: string } = {},
): Promise<{ items: { id: string; title: string }[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(1, opts.limit ?? PUBLIC_PAGES_LIMIT), PUBLIC_PAGES_MAX)
  const after = decodePublicCursor(opts.cursor)
  const strip = (rows: PublicListRow[]) => rows.map((r) => ({ id: r.id, title: r.title }))

  const { objects } = await fga.listObjects({ user: ANON, relation: 'view', type: 'page' })
  const pageIds = (objects ?? []).map((o: string) => o.replace(/^page:/, ''))

  if (pageIds.length >= LIST_OBJECTS_TRUNCATION_FLOOR) {
    const items: { id: string; title: string }[] = []
    const width = limit * CONFIRM_OVER_FETCH
    let cursor = after
    // Read windows until the page fills, the tenant runs out, or the per-request budget is spent. Without
    // the budget, a tenant whose published pages are mostly non-public would make one request scan the
    // whole tenant. When the budget runs out the response is short and carries a cursor.
    for (let window = 0; window < CONFIRM_MAX_WINDOWS; window++) {
      const candidates = await load.loadPublishedCandidates({ limit: width, after: cursor })
      if (candidates.length === 0) return { items, nextCursor: null }
      const confirmed = await filterAuthorized(fga, ANON, 'view', candidates.map((r) => r.id), undefined, 'page', 4)
      for (const r of candidates) {
        // The loop's own cursor, in the full-precision shape, so the next window does not re-read
        // candidates already examined.
        cursor = { createdAt: cursorAtOf(r), id: r.id }
        if (confirmed.has(r.id)) items.push({ id: r.id, title: r.title })
        if (items.length >= limit) return { items, nextCursor: encodePublicCursor(r) }
      }
      // fewer candidates than requested: nothing after this
      if (candidates.length < width) return { items, nextCursor: null }
    }
    return { items, nextCursor: cursor ? `${cursor.createdAt}|${cursor.id}` : null }
  }

  if (pageIds.length === 0) return { items: [], nextCursor: null }
  // Below the ceiling the ListObjects set is complete. Fetch one row past the limit to detect a next page.
  const rows = await load.loadByIds(pageIds, { limit: limit + 1, after })
  const page = rows.slice(0, limit)
  return { items: strip(page), nextCursor: rows.length > limit && page.length > 0 ? encodePublicCursor(page[page.length - 1]!) : null }
}

// ── Fastify plugin ────────────────────────────────────────────────────────

export async function publicPlugin(app: FastifyInstance) {
  // GET /public/spaces/:spaceId/pages: the published, public page tree of a public space for the
  // anonymous reader. The space must be anonymously viewable, and every node is checked individually,
  // so non-public pages and their subtrees never appear.
  app.get<{ Params: { spaceId: string } }>('/public/spaces/:spaceId/pages', async (req, reply) => {
    const tenant = await resolveTenantForRequest(req.headers.host ?? '')
    if (!tenant) return problem(reply, 404, 'not_found', 'not found')
    if (!(await tenantPublicEnabled(tenant.id))) return problem(reply, 404, 'not_found', 'not found') // public surface off
    const spacePublic = await checkRelation(fgaClient, ANON, 'viewer', { type: 'space', id: req.params.spaceId })
    if (!spacePublic) return problem(reply, 404, 'not_found', 'not found')
    // The FGA viewer check spans the shared store, so also require the space to belong to this tenant.
    // Otherwise another tenant's public-space id would answer 200 with an empty tree and reveal itself.
    const spaceRow = await withTenantTx(tenant.id, async (tx) => {
      const [r] = await tx<{ id: string; noindex: boolean }[]>`SELECT id, noindex FROM spaces WHERE id = ${req.params.spaceId}`
      return r ?? null
    }) as { id: string; noindex: boolean } | null
    if (!spaceRow) return problem(reply, 404, 'not_found', 'not found')
    // Public spaces are noindex by default. The single-page route ORs the space flag per page instead.
    if (spaceRow.noindex) reply.header('X-Robots-Tag', 'noindex')
    const roots = await loadPublicSpaceRoots(tenant.id, req.params.spaceId)
    const tree: PublicChild[] = []
    for (const r of roots) {
      if (!(await checkRelation(fgaClient, ANON, 'view', { type: 'page', id: r.id }))) continue
      tree.push({ id: r.id, title: r.title, children: await loadPublicChildTree(tenant.id, r.id) })
    }
    // The space home is included in the same response, under the same gates. The client accepts both
    // the legacy array and the {home, tree} object.
    const homeRow = await withTenantTx(tenant.id, async (tx) => {
      const [r] = await tx<{ id: string; title: string }[]>`
        SELECT p.id, p.title FROM pages p JOIN spaces s ON s.id = p.space_id
        WHERE s.id = ${req.params.spaceId} AND p.id = s.home_page_id
          AND p.published_at IS NOT NULL AND p.deleted_at IS NULL`
      return r ?? null
    }) as { id: string; title: string } | null
    const home = homeRow && (await checkRelation(fgaClient, ANON, 'view', { type: 'page', id: homeRow.id }))
      ? { id: homeRow.id, title: homeRow.title }
      : null
    return reply.send({ home, tree })
  })

  // One branch of the public tree. The caller is anonymous and names the parent, so the parent check in
  // `listPublicBranch` is essential.
  app.get<{ Params: { spaceId: string }; Querystring: { parent?: string; cursor?: string; limit?: string } }>(
    '/public/spaces/:spaceId/pages/branch', async (req, reply) => {
      const tenant = await resolveTenantForRequest(req.headers.host ?? '')
      if (!tenant) return problem(reply, 404, 'not_found', 'not found')
      // Public surface off: 404.
      if (!(await tenantPublicEnabled(tenant.id))) return problem(reply, 404, 'not_found', 'not found')
      if (!(await checkRelation(fgaClient, ANON, 'viewer', { type: 'space', id: req.params.spaceId }))) {
        return problem(reply, 404, 'not_found', 'not found')
      }
      // The space must also belong to this tenant (the FGA check spans the shared store).
      const spaceRow = (await withTenantTx(tenant.id, async (tx) => {
        const [r] = await tx<{ id: string; noindex: boolean }[]>`SELECT id, noindex FROM spaces WHERE id = ${req.params.spaceId}`
        return r ?? null
      })) as { id: string; noindex: boolean } | null
      if (!spaceRow) return problem(reply, 404, 'not_found', 'not found')
      // Same noindex header as the whole-tree route.
      if (spaceRow.noindex) reply.header('X-Robots-Tag', 'noindex')
      const asked = Number.parseInt(req.query.limit ?? '', 10)
      const parentRaw = req.query.parent
      const parentId = !parentRaw || parentRaw === 'root' ? null : parentRaw
      // The anchor id is sealed (the anonymous caller must not receive a page id it was not shown) and
      // bound to this workspace, space and parent.
      const scope = `public-branch:${req.params.spaceId}:${parentId ?? 'root'}`
      const cursor = openCursor(req.query.cursor, tenant.id, scope)
      const raw = await listPublicBranch(tenant.id, {
        spaceId: req.params.spaceId,
        parentId,
        ...(Number.isFinite(asked) ? { limit: asked } : {}),
        ...(cursor ? { cursor } : {}),
      })
      const branch = { ...raw, nextCursor: sealNext(raw.nextCursor, tenant.id, scope) }
      // The root branch also returns the space home, under the same gates (published and anonymously
      // viewable), else null.
      if (parentId !== null) return branch
      const homeRow = (await withTenantTx(tenant.id, async (tx) => {
        const [r] = await tx<{ id: string; title: string }[]>`
          SELECT p.id, p.title FROM pages p JOIN spaces s ON s.id = p.space_id
          WHERE s.id = ${req.params.spaceId} AND p.id = s.home_page_id
            AND p.published_at IS NOT NULL AND p.deleted_at IS NULL`
        return r ?? null
      })) as { id: string; title: string } | null
      const home = homeRow && (await checkRelation(fgaClient, ANON, 'view', { type: 'page', id: homeRow.id }))
        ? { id: homeRow.id, title: homeRow.title }
        : null
      return { ...branch, home }
    })

  // GET /public/pages/:pageId: single public page, read-only.
  app.get<{ Params: { pageId: string } }>('/public/pages/:pageId', async (req, reply) => {
    const tenant = await resolveTenantForRequest(req.headers.host ?? '')
    if (!tenant) return problem(reply, 404, 'not_found', 'not found')
    if (!(await tenantPublicEnabled(tenant.id))) return problem(reply, 404, 'not_found', 'not found') // public surface off

    // Checked as user:anonymous, which matches a page or public-space `user:*` grant. 404 rather than
    // 403 so private pages are not revealed.
    const isPublic = await checkRelation(fgaClient, ANON, 'view', { type: 'page', id: req.params.pageId })
    if (!isPublic) return problem(reply, 404, 'not_found', 'not found')

    const page = await loadPublicPage(tenant.id, req.params.pageId)
    if (!page) return problem(reply, 404, 'not_found', 'not found')

    // Each `:::tagged`/`:::children` directive is replaced with the static list baked at publish time as
    // anonymous, never a live per-viewer lookup that would let a visitor probe member-only pages. A
    // missing or mismatched snapshot renders nothing.
    const baked = page.published_query_snapshot ? (JSON.parse(page.published_query_snapshot) as ListSnapshot) : null
    const snapshot = await withTenantTx(tenant.id, (tx) => confirmListSnapshotForAnon(tx, fgaClient, baked))
    const content = substituteListSnapshots(page.published_md ?? '', snapshot)

    // X-Robots-Tag is authoritative for crawlers. `noindex` is also returned so the SPA can mirror it
    // as a meta tag.
    if (page.noindex) reply.header('X-Robots-Tag', 'noindex')
    // The response leaves out internal ACLs, created_by, revision history and presigned URLs. Children
    // are checked individually by loadPublicChildTree.
    //
    // Count the read for page analytics (entitled tenants only), deduped per IP, page and day with the
    // IP hashed and never stored. It runs after the view gate, so only public pages are recorded, and a
    // collection failure never fails the read.
    await collectPageViewEvent({
      tenant: { id: tenant.id, plan: tenant.plan }, pageId: page.id, viewerClass: 'anon', ip: req.ip,
    }).catch(() => {})

    const children = await loadPublicChildTree(tenant.id, page.id)
    // The space name and icon are shown in the header so the standalone /pub view has context. The
    // caller can already read this page in full.
    return reply.send({
      id: page.id,
      title: page.title,
      content,
      noindex: page.noindex,
      children,
      space: {
        name: page.space_name,
        iconImageUrl: page.space_icon_key ? `/spaces/${page.space_id}/icon-image` : null,
      },
      // Whether this workspace allows copying, and where a signed-out visitor signs in (the account
      // issuer when one is configured, otherwise null). Both are the same for every page of the workspace.
      copy: { enabled: await publicCopyEnabled(tenant.id), accountSignInUrl: accountSignInUrl() },
    })
  })

  // GET /public/pages: all public pages in the current tenant (FGA list_objects as anonymous, filtered
  // to the tenant via RLS).
  app.get<{ Querystring: { limit?: string; cursor?: string } }>('/public/pages', async (req, reply) => {
    const tenant = await resolveTenantForRequest(req.headers.host ?? '')
    if (!tenant) return problem(reply, 404, 'not_found', 'not found')
    if (!(await tenantPublicEnabled(tenant.id))) return problem(reply, 404, 'not_found', 'not found') // public surface off

    const page = await listPublicPages(fgaClient, publicPageLoaders(tenant.id), {
      limit: Number(req.query.limit) || undefined,
      cursor: openCursor(req.query.cursor, tenant.id, 'public-pages'),
    })
    return reply.send({ ...page, nextCursor: sealNext(page.nextCursor, tenant.id, 'public-pages') })
  })

  // ── public resource resolvers ──
  //
  // Attachment routes resolve the owning page under tenant RLS (a cross-tenant id is a uniform 404), run
  // the public gate on that page, then call the shared service as user:anonymous, which checks `view`
  // again.
  // A hidden attachment (pending, deleted, or not referenced by a published body) must answer with the
  // same body as a missing id, so the service's thrown 404 is re-sent as the route's own 404.
  const isNotFound = (e: unknown) => (e as { statusCode?: number }).statusCode === 404
  const publicAttachmentPage = async (tenantId: string, attId: string): Promise<string | null> => {
    const rows = await withTenantTx(tenantId, async (tx) =>
      tx<{ page_id: string }[]>`SELECT page_id FROM attachments WHERE id = ${attId}`) as { page_id: string }[]
    return rows[0]?.page_id ?? null
  }

  app.get<{ Params: { id: string } }>('/public/attachments/:id/download', async (req, reply) => {
    const tenant = await resolveTenantForRequest(req.headers.host ?? '')
    if (!tenant) return problem(reply, 404, 'not_found', 'not found')
    if (!(await tenantPublicEnabled(tenant.id))) return problem(reply, 404, 'not_found', 'not found')
    const pageId = await publicAttachmentPage(tenant.id, req.params.id)
    if (!pageId || !(await publicResourceGate(req.headers.host ?? '', pageId))) return problem(reply, 404, 'not_found', 'not found')
    const db = await acquireTenantDb(tenant)
    try {
      const result = await downloadAttachment(db, app.storageDriver, app.fga, { id: req.params.id, subject: ANON })
      return reply.send(result)
    } catch (e) {
      if (isNotFound(e)) return problem(reply, 404, 'not_found', 'not found')
      throw e
    } finally { await db.release() }
  })

  app.get<{ Params: { id: string } }>('/public/attachments/:id/inline', async (req, reply) => {
    const tenant = await resolveTenantForRequest(req.headers.host ?? '')
    if (!tenant) return problem(reply, 404, 'not_found', 'not found')
    if (!(await tenantPublicEnabled(tenant.id))) return problem(reply, 404, 'not_found', 'not found')
    const pageId = await publicAttachmentPage(tenant.id, req.params.id)
    if (!pageId || !(await publicResourceGate(req.headers.host ?? '', pageId))) return problem(reply, 404, 'not_found', 'not found')
    const db = await acquireTenantDb(tenant)
    try {
      const { bytes, contentType, filename } = await inlineAttachment(db, app.storageDriver, app.fga, { id: req.params.id, subject: ANON })
      // Same XSS headers as the member/guest inline proxy: sniffed type, inline disposition, nosniff,
      // no-execute CSP.
      reply.header('Content-Type', contentType)
      reply.header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(filename)}`)
      reply.header('X-Content-Type-Options', 'nosniff')
      reply.header('Content-Security-Policy', "default-src 'none'; object-src 'none'; script-src 'none'")
      reply.header('Cache-Control', 'public, max-age=300') // public bytes, briefly cacheable
      return reply.send(Buffer.from(bytes))
    } catch (e) {
      if (isNotFound(e)) return problem(reply, 404, 'not_found', 'not found')
      throw e
    } finally { await db.release() }
  })

  // POST /public/pages/:pageId/plantuml/render: anonymous server render. Gate order: public switch,
  // anonymous view, published, then the source must hash-match a plantuml fence in this page's published
  // body (400 before any Kroki fetch). Then cache lookup, and on a miss per-tenant and per-IP rate
  // limits. `theme` is a dark/light flag and part of the cache key. The Kroki URL is operator-fixed.
  app.post<{ Params: { pageId: string }; Body: { source?: string; theme?: string } }>('/public/pages/:pageId/plantuml/render', async (req, reply) => {
    const tenant = await publicResourceGate(req.headers.host ?? '', req.params.pageId)
    if (!tenant) return problem(reply, 404, 'not_found', 'not found')
    const source = req.body?.source
    if (typeof source !== 'string' || !source.trim()) return problemFromLegacy(reply, 400, 'source is required')
    const rows = await withTenantTx(tenant.id, async (tx) =>
      tx<{ published_md: string | null }[]>`SELECT published_md FROM pages WHERE id = ${req.params.pageId}`) as { published_md: string | null }[]
    const fences = extractPlantumlFences(rows[0]?.published_md ?? '')
    const sent = normalizeUml(source)
    if (!fences.some((f) => normalizeUml(f) === sent)) {
      return problemFromLegacy(reply, 400, 'source is not a diagram of this page') // refused before any fetch
    }
    const dark = req.body?.theme === 'dark'
    const cacheKey = `pub:uml:${tenant.id}:${createHash('sha256').update(sent).update(dark ? '|d' : '|l').digest('hex')}`
    const hit = await app.valkey.getBuffer(cacheKey).catch(() => null)
    if (hit && hit.length) return reply.header('content-type', 'image/png').send(hit)
    const okTenant = await bumpRateBucket(app.valkey, `rl:pubuml:t:${tenant.id}`, PUBLIC_RENDER_TENANT_MAX, API_RATE_LIMIT_WINDOW_S)
    const okIp = await bumpRateBucket(app.valkey, `rl:pubuml:ip:${req.ip}`, PUBLIC_RENDER_IP_MAX, API_RATE_LIMIT_WINDOW_S)
    if (!okTenant || !okIp) return tooManyRequests(reply, { code: 'rate_limited', retryAfterS: API_RATE_LIMIT_WINDOW_S, detail: 'rate limited' })
    const png = await renderPlantuml(source, { dark })
    if (!png) return reply.code(204).send() // the caller keeps the source fence
    void app.valkey.set(cacheKey, Buffer.from(png), 'EX', PUBLIC_RENDER_CACHE_TTL_S).catch(() => {})
    return reply.header('content-type', 'image/png').send(png)
  })

  // GET /public/pages/:pageId/transclude/:refId: anonymous transclusion. The referenced page goes
  // through its own gate in resolveTranscludeRef (anonymous view and published), and any failure is one 404.
  // Nested embeds are never fetched by the client renderer, which bounds depth and cycles.
  app.get<{ Params: { pageId: string; refId: string } }>('/public/pages/:pageId/transclude/:refId', async (req, reply) => {
    const tenant = await publicResourceGate(req.headers.host ?? '', req.params.pageId)
    if (!tenant) return problem(reply, 404, 'not_found', 'not found')
    const db = await acquireTenantDb(tenant)
    try {
      const r = await resolveTranscludeRef({ db, fga: app.fga }, { principal: ANON, refPageId: req.params.refId })
      if (r.ok) return { content: r.content }
      return problem(reply, r.reason === 'denied' ? 404 : 422, r.reason === 'denied' ? 'not_found' : 'transclude_unavailable', 'transclude not available', { reason: r.reason })
    } finally { await db.release() }
  })
}
