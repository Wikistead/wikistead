import { randomUUID } from 'node:crypto'
import type { Sql } from 'postgres'
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { OpenFgaClient } from '@openfga/sdk'
import { check, filterAuthorized, writeTuples, deleteTuples, deleteObjectTuples, readObjectTuples, readObjectTuplesPage, readUserTuplesByType, requireTenantAdmin, requireTenantAdminOr404, isSpaceCreator, isAlreadyConverged } from '@wikistead/authz'
import { resolveEntitlements } from '@wikistead/entitlements'
import { isAccentKey } from '@wikistead/types'
import { emit } from '@wikistead/events'
import { assertGranteeIsMember } from '../auth/member-principal.js'
import { spaceGrantTuplesFor, ADMIN_CLASS_ROLE_CAPS } from '../space-grant-expansion.js'
import { enqueueOutbox, processOutboxAsync } from '../search/index.js'
import type { SearchDriver } from '../search/index.js'
import { groupGrantee, groupNameByFgaId, knownGroupNames, confirmedGroupNames, resolveGroupName } from '../auth/group-sync.js'
import { resolveAuthorIdentities } from '../author-identity.js'
import { auditIfEntitled } from '../audit/sink.js'
import { deletePinsForResources } from './pins.js'
import { sweepWatchesForResources, sweepUnviewableWatches } from './notifications.js'
import { bumpRateBucket } from '../rate-limit.js'
import { runPreparedImport, resolveImportPublish, ImportTooLargeError, ImportInvalidError } from '../import/index.js'
import { prepareAnyImport, sniffImportFile, ImportFileError } from '../import/file-import.js'
import { IMPORT_SYNC_MAX_NODES, enqueueImportJob, assertCanQueueImport, readImportStatus, ImportBusyError, issueImportUpload, confirmImportUpload, ImportUploadNotFoundError, ImportUploadMissingError, importUploadIssueMax } from '../import/jobs.js'
import type { StorageDriver } from '../storage/index.js'
import { enqueueStoragePurge } from '../storage/purge-outbox.js'
import { encryptCursorId, decryptCursorId } from './opaque-cursor-id.js'
import { openCursor, sealNext, limitParam } from '../pagination-cursor.js'
import type { TenantDb } from '../db/index.js'
import { pool } from '../db/index.js'
import { rescuePagesPointingInto } from '../page-parent.js'
import { resolveTenantPlan, TENANT_PLAN_COLUMNS, type TenantPlanRow } from '../plan.js'
import { DISPLAY_NAME_MAX, displayName } from '../display-name.js'
import { problem, problemFromLegacy, tooManyRequests } from '../problem.js'

interface SpaceRow { id: string; tenant_id: string; name: string; created_at: Date }
export interface Space { id: string; tenantId: string; name: string; createdAt: Date; capability?: 'view' | 'edit' | 'manage'; canModerate?: boolean; canManageAccess?: boolean; accentKey?: string | null; iconImageUrl?: string | null; homePageId?: string | null; deleteMode?: 'trash_only' | 'both' | 'direct_only' }
function toSpace(r: SpaceRow): Space {
  return { id: r.id, tenantId: r.tenant_id, name: r.name, createdAt: r.created_at }
}

// Space icon image: server-generated key and magic-byte sniff, never the client content-type.
// png/jpeg/webp only. The icon is a public asset, so an SVG would be stored XSS.
const ICON_MAX_BYTES = 512 * 1024
// Bound the raw JSON body before parse (base64 ≈ 1.34x, which fits a 512KB image plus JSON overhead).
const ICON_BODY_LIMIT = 1_000_000
// Bounds the compressed base64 upload (~200MB zip → ~270MB JSON). IMPORT_MAX_* bound the inflated size.
const IMPORT_BODY_LIMIT = 280 * 1024 * 1024
function sniffImage(b: Uint8Array): { mime: string; ext: string } | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: 'image/png', ext: 'png' }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' }
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return { mime: 'image/webp', ext: 'webp' }
  return null
}

// Each single-file refusal has a stable code that the client translates. `limitBytes` lets it
// show the size limit.
function importFileProblem(reply: FastifyReply, e: ImportFileError) {
  return problem(reply, e.status, e.code, e.message, e.limitBytes != null ? { limitBytes: e.limitBytes } : undefined)
}

// ── Service functions ─────────────────────────────────────────────────────

// No search outbox entry: a new space has no pages to index.
export async function createSpace(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; userId: string; name: string; plan: string; personal?: boolean },
): Promise<Space> {
  const ent = resolveEntitlements(args.plan)
  // maxSpaces: count and insert run in one transaction under a per-tenant advisory lock, so two
  // concurrent creates at the cap cannot both pass. Personal spaces are exempt so first sign-in
  // always succeeds.
  // Creating a shared space requires `tenant#space_creator` (admins always pass via the model).
  if (!args.personal) {
    if (!(await isSpaceCreator(fga, args.userId, args.tenantId))) {
      // Fastify serialises `code` into the body and drops `reason`. The client needs it to explain the denial.
      throw Object.assign(new Error('space creation is restricted'), { statusCode: 403, code: 'space_creator', reason: 'space_creator' })
    }
  }
  // A personal space is named by the server at first sign-in, which must never fail over a long display name: cut it.
  const name = displayName(args.personal ? [...args.name].slice(0, DISPLAY_NAME_MAX).join('') : args.name, 'name')
  const row = await db.tx(async (tx) => {
    if (args.personal) {
      // One personal space per workspace, ever. The conditional UPDATE picks one winner among
      // concurrent first sign-ins and commits with the space, so a failed FGA write rolls it back.
      const claimed = await tx`
        UPDATE tenants SET personal_space_pending = false WHERE id = ${args.tenantId} AND personal_space_pending RETURNING id`
      if (claimed.length === 0) throw Object.assign(new Error('personal space already offered'), { code: PERSONAL_SPACE_NOT_PENDING })
    }
    if (!args.personal && isFinite(ent.maxSpaces)) {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`space:${args.tenantId}`}))`
      const [{ count }] = await tx<[{ count: string }]>`SELECT count(*)::text AS count FROM spaces WHERE personal_owner_sub IS NULL`
      if (Number(count) >= ent.maxSpaces) {
        throw Object.assign(new Error('space limit reached'), { statusCode: 403 })
      }
    }
    const [r] = await tx<SpaceRow[]>`
      INSERT INTO spaces (tenant_id, name, personal_owner_sub, personal_reindexed_at)
      VALUES (${args.tenantId}, ${name}, ${args.personal ? args.userId : null}, ${args.personal ? new Date() : null})
      RETURNING id, tenant_id, name, created_at
    `
    await writeTuples(fga, [
      { user: `tenant:${args.tenantId}`, relation: 'tenant',  object: `space:${r.id}` },
      { user: `user:${args.userId}`,    relation: 'manager', object: `space:${r.id}` },
      // Keeps workspace admins out of a personal space. Written with the tenant tuple so the space
      // never exists without it. `personal_reindexed_at` is set at insert since there is nothing to reindex.
      ...(args.personal ? [{ user: 'user:*', relation: 'personal', object: `space:${r.id}` }] : []),
    ])
    return r
  })
  const space = toSpace(row as SpaceRow)
  emit({ type: 'space.created', tenantId: args.tenantId, spaceId: space.id, actorId: args.userId })
  return space
}

const PERSONAL_SPACE_NOT_PENDING = 'personal_space_not_pending'

// The personal space is created once per workspace, for the first administrator to sign in, and
// never again (joining or deleting it does not recreate one). `tenants.personal_space_pending` starts
// true and createSpace clears it. Called best-effort from sign-in: a failure must not block login.
export async function ensurePersonalSpace(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; userId: string; name: string; plan: string; role: string },
): Promise<Space | null> {
  if (args.role !== 'admin') return null
  // Fast path: the flag is false on every workspace but a brand-new one, so most sign-ins stop here.
  const [t] = await db.sql<{ pending: boolean }[]>`SELECT personal_space_pending AS pending FROM tenants WHERE id = ${args.tenantId}`
  if (!t?.pending) return null
  try {
    // Non-null only on the call that created it, so the caller can do first-time work once.
    return await createSpace(db, fga, { tenantId: args.tenantId, userId: args.userId, name: args.name, plan: args.plan, personal: true })
  } catch (err) {
    // Another sign-in won the claim (or hit the per-owner unique constraint): not an error.
    const code = (err as { code?: string })?.code
    if (code !== PERSONAL_SPACE_NOT_PENDING && code !== '23505') throw err
    return null
  }
}

// Minimal space header for the guest reader: name and public icon only. The guest route enforces
// the share-link binding. With `viewer`, homePageId is returned only when the caller can view the
// home page. Otherwise it is null, so it does not reveal an unpublished page.
export async function getSpaceInfo(
  db: TenantDb,
  spaceId: string,
  viewer?: { fga: OpenFgaClient; subject: string; context?: { current_time: string } },
): Promise<{ name: string; iconImageUrl: string | null; homePageId: string | null } | null> {
  const [row] = await db.sql<{ name: string; icon_image_key: string | null; home_page_id: string | null }[]>`
    SELECT s.name, ss.icon_image_key, s.home_page_id
    FROM spaces s LEFT JOIN space_settings ss ON ss.space_id = s.id
    WHERE s.id = ${spaceId}
  `
  if (!row) return null
  let homePageId: string | null = null
  if (row.home_page_id && viewer) {
    const ok = await check(viewer.fga, viewer.subject, 'view', { type: 'page', id: row.home_page_id }, viewer.context).catch(() => false)
    homePageId = ok ? row.home_page_id : null
  }
  return { name: row.name, iconImageUrl: row.icon_image_key ? `/spaces/${spaceId}/icon-image` : null, homePageId }
}

/** How many spaces one response may carry. */
export const SPACES_PAGE_LIMIT = 100

export interface SpacesPage { spaces: Space[]; nextCursor: string | null; restarted?: boolean }

/**
 * Every space the caller may see, by walking all pages. Loops until `nextCursor` is absent, because
 * listSpaces filters after its query, so a page can be empty while later pages are not.
 */
export async function listAllSpaces(db: TenantDb, fga: OpenFgaClient, userId: string, tenantId: string): Promise<Space[]> {
  const out: Space[] = []
  let cursor: string | null = null
  do {
    const page: SpacesPage = await listSpaces(db, fga, userId, tenantId, { cursor: cursor ?? undefined })
    out.push(...page.spaces)
    cursor = page.nextCursor
  } while (cursor)
  return out
}

// Row shape shared by the listing and the id resolver so both return identical objects.
type EnrichableSpaceRow = SpaceRow & {
  accent_key: string | null; icon_image_key: string | null; home_page_id: string | null
  delete_mode: string | null; tenant_delete_mode: string | null
}

// Authorization and shaping shared by listSpaces and POST /spaces/resolve. Drops non-viewable rows,
// derives capabilities with batched FGA checks, and shows the home pointer only if it is viewable.
// FGA errors throw so a request fails as a whole instead of dropping a visible space.
async function enrichSpaceRows(
  fga: OpenFgaClient, userId: string, page: EnrichableSpaceRow[],
): Promise<Space[]> {
  const user = `user:${userId}`
  const spaceIds = page.map((r) => r.id)
  const [viewSet, editSet, manageSet, moderateSet, accessSet] = await Promise.all([
    filterAuthorized(fga, user, 'view', spaceIds, undefined, 'space'),
    filterAuthorized(fga, user, 'edit', spaceIds, undefined, 'space'),
    filterAuthorized(fga, user, 'manage', spaceIds, undefined, 'space'),
    filterAuthorized(fga, user, 'moderate', spaceIds, undefined, 'space'),
    filterAuthorized(fga, user, 'manageAccess', spaceIds, undefined, 'space'),
  ])
  const capById = new Map(page.map((r) => {
    const capability: Space['capability'] | null =
      manageSet.has(r.id) ? 'manage' : editSet.has(r.id) ? 'edit' : viewSet.has(r.id) ? 'view' : null
    return [r.id, { capability, canModerate: moderateSet.has(r.id), canManageAccess: accessSet.has(r.id) }] as const
  }))
  const homePageIds = page
    .filter((r) => r.home_page_id != null && capById.get(r.id)?.capability != null)
    .map((r) => r.home_page_id as string)
  const homeOk = await filterAuthorized(fga, user, 'view', homePageIds) // type defaults to 'page'
  const homeVisible = new Map(page.map((r) => [r.id, r.home_page_id != null && homeOk.has(r.home_page_id)] as const))
  return page.filter((r) => capById.get(r.id)?.capability != null).map((r) => ({
    ...toSpace(r), capability: capById.get(r.id)!.capability!, canModerate: capById.get(r.id)!.canModerate, canManageAccess: capById.get(r.id)!.canManageAccess, accentKey: r.accent_key,
    iconImageUrl: r.icon_image_key ? `/spaces/${r.id}/icon-image` : null,
    homePageId: homeVisible.get(r.id) ? r.home_page_id : null,
    deleteMode: (r.delete_mode ?? r.tenant_delete_mode ?? 'trash_only') as 'trash_only' | 'both' | 'direct_only',
  }))
}

/** How many ids one resolve request may carry (pins + recents + current fit comfortably). */
export const SPACES_RESOLVE_LIMIT = 100

// Resolve spaces by id without walking the whole list. Every requested id is in the result. A space
// the caller cannot view and one that does not exist are both null, so existence is not revealed.
// An FGA error fails the whole request. Returning entries would make a client read them as deleted.
export async function resolveSpaces(
  db: TenantDb, fga: OpenFgaClient, userId: string, ids: string[],
): Promise<Record<string, Space | null>> {
  const wanted = [...new Set(ids)].slice(0, SPACES_RESOLVE_LIMIT)
  const out: Record<string, Space | null> = {}
  for (const id of wanted) out[id] = null
  if (wanted.length === 0) return out
  const rows = await db.sql<EnrichableSpaceRow[]>`
    SELECT s.id, s.tenant_id, s.name, s.created_at, s.home_page_id, ss.accent_key, ss.icon_image_key,
           s.delete_mode, (SELECT delete_mode FROM tenant_settings LIMIT 1) AS tenant_delete_mode
    FROM spaces s LEFT JOIN space_settings ss ON ss.space_id = s.id
    WHERE s.id = ANY(${wanted})
  `
  for (const space of await enrichSpaceRows(fga, userId, rows)) out[space.id] = space
  return out
}

export async function listSpaces(
  db: TenantDb, fga: OpenFgaClient, userId: string, tenantId: string,
  opts: { limit?: number; cursor?: string; q?: string; order?: 'created' | 'name' } = {},
): Promise<SpacesPage> {
  // accent_key and the resolved delete mode are included so the client needs no per-space fetch
  // (the delete mode only shapes the menu, and the routes enforce it).
  // Keyset pagination with `s.id` as tiebreaker: created_at is not unique when spaces are created in
  // one transaction, and ties at a page boundary would repeat or skip rows.
  const limit = Math.min(200, Math.max(1, opts.limit ?? SPACES_PAGE_LIMIT))
  // ILIKE substring filter, matching the members filter (wildcards are not escaped there either).
  // It runs before the authorization pass, so it can only narrow the result.
  const q = opts.q?.trim() || null
  // Name order uses its own keyset, (lower(name), id), and is bound into the cursor like q.
  const order: 'created' | 'name' = opts.order === 'name' ? 'name' : 'created'
  // The cursor is bound to the q and order that created it. A mismatch restarts from the top and
  // sets `restarted`.
  // The tiebreak id is encrypted (AES-256-GCM, tenant-bound via AAD) in the cursor: the boundary row
  // may be a space the caller cannot see, and a plain id or keyless hash would confirm it exists.
  let restarted = false
  let after: { at: string; id: string } | null = null
  if (opts.cursor) {
    const [at, idToken, qtag, ordertag] = opts.cursor.split('|')
    const expected = q ? encodeURIComponent(q) : ''
    // An empty string is a valid decrypted id (the "before every id" sentinel), so compare to null.
    const id = idToken ? decryptCursorId(idToken, tenantId) : null
    if (at != null && id !== null && (qtag ?? '') === expected && (ordertag ?? 'created') === order) after = { at: decodeURIComponent(at), id }
    else restarted = true
  }
  const rows = await db.sql<(EnrichableSpaceRow & { cursor_at: string })[]>`
    SELECT s.id, s.tenant_id, s.name, s.created_at, s.home_page_id, ss.accent_key, ss.icon_image_key,
           -- Epoch text, not a formatted timestamp: the driver would parse that into a JS Date and
           -- drop microseconds, repeating the boundary row on the next page.
           ${order === 'name' ? db.sql`lower(s.name) AS cursor_at,` : db.sql`extract(epoch from s.created_at)::text AS cursor_at,`}
           s.delete_mode, (SELECT delete_mode FROM tenant_settings LIMIT 1) AS tenant_delete_mode
    FROM spaces s LEFT JOIN space_settings ss ON ss.space_id = s.id
    WHERE TRUE
      ${q ? db.sql`AND s.name ILIKE ${'%' + q + '%'}` : db.sql``}
      ${after ? (order === 'name'
        ? db.sql`AND (lower(s.name), s.id) > (${after.at}, ${after.id})`
        : db.sql`AND (s.created_at, s.id) > (to_timestamp(${after.at}::numeric), ${after.id})`) : db.sql``}
    ${order === 'name' ? db.sql`ORDER BY lower(s.name), s.id` : db.sql`ORDER BY s.created_at, s.id`}
    LIMIT ${limit + 1}
  `
  // one row past the limit answers "is there more" without a second count query
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  // The cursor comes from the last SQL row, visible or not: authorization filters after
  // the query, so a page may be empty. Callers keep walking while `nextCursor` is non-null.
  const lastRow = page[page.length - 1]
  // The first field is URI-encoded because names can contain '|'. The order tag is only added
  // when non-default.
  const nextCursor = hasMore && lastRow
    ? `${encodeURIComponent(lastRow.cursor_at)}|${encryptCursorId(lastRow.id, tenantId)}${q || order === 'name' ? `|${q ? encodeURIComponent(q) : ''}` : ''}${order === 'name' ? '|name' : ''}`
    : null
  const spaces = await enrichSpaceRows(fga, userId, page)
  return restarted ? { spaces, nextCursor, restarted: true } : { spaces, nextCursor }
}

// Set or clear a space's accent. Requires manage and the branding entitlement
// (403 upgrade_required otherwise). accentKey is a preset from ACCENT_PRESETS, or null to inherit.
export async function updateSpaceBranding(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { spaceId: string; tenantId: string; userId: string; plan: string; accentKey: string | null },
): Promise<void> {
  await requireSpaceManage(fga, args.userId, args.spaceId)
  if (!resolveEntitlements(args.plan).branding) {
    throw Object.assign(new Error('branding requires an upgrade'), { statusCode: 403, code: 'upgrade_required' })
  }
  if (args.accentKey !== null && !isAccentKey(args.accentKey)) {
    throw Object.assign(new Error('unknown accent'), { statusCode: 400 })
  }
  await db.sql`
    INSERT INTO space_settings (space_id, tenant_id, accent_key, updated_at)
    VALUES (${args.spaceId}, ${args.tenantId}, ${args.accentKey}, now())
    ON CONFLICT (space_id) DO UPDATE SET accent_key = ${args.accentKey}, updated_at = now()
  `
  emit({ type: 'space.branding_updated', tenantId: args.tenantId, spaceId: args.spaceId, actorId: args.userId })
}

// `space_settings.icon` (a former text-glyph icon) is unused. An icon is an image or initials.

// Upload a space icon (manage-gated, no entitlement). Takes base64. The body is bounded by the route
// and the decoded size is checked here. Type comes from magic bytes and the key is server-generated.
// Mirrors setTenantLogo.
export async function setSpaceIconImage(
  db: TenantDb,
  fga: OpenFgaClient,
  storage: StorageDriver,
  args: { spaceId: string; tenantId: string; userId: string; dataBase64: string },
): Promise<void> {
  await requireSpaceManage(fga, args.userId, args.spaceId)
  const bytes = Buffer.from(args.dataBase64 ?? '', 'base64')
  if (bytes.length === 0) throw Object.assign(new Error('empty image'), { statusCode: 400 })
  if (bytes.length > ICON_MAX_BYTES) throw Object.assign(new Error('image too large'), { statusCode: 413 })
  const kind = sniffImage(bytes)
  if (!kind) throw Object.assign(new Error('unsupported image (png, jpeg, webp only)'), { statusCode: 400 })

  const key = `spaces/${args.spaceId}/icon-${randomUUID()}.${kind.ext}`
  await storage.putObject(key, bytes, kind.mime)
  // The old key is read FOR UPDATE and its purge enqueued in the same transaction.
  await db.tx(async (tx) => {
    const [old] = await tx<{ icon_image_key: string | null }[]>`SELECT icon_image_key FROM space_settings WHERE space_id = ${args.spaceId} FOR UPDATE`
    await tx`
      INSERT INTO space_settings (space_id, tenant_id, icon_image_key, icon_image_content_type, updated_at)
      VALUES (${args.spaceId}, ${args.tenantId}, ${key}, ${kind.mime}, now())
      ON CONFLICT (space_id) DO UPDATE SET icon_image_key = ${key}, icon_image_content_type = ${kind.mime}, updated_at = now()
    `
    if (old?.icon_image_key && old.icon_image_key !== key) await enqueueStoragePurge(tx, { tenantId: args.tenantId, kind: 'space_icon', s3Key: old.icon_image_key })
  })
  emit({ type: 'space.updated', tenantId: args.tenantId, spaceId: args.spaceId, actorId: args.userId })
}

export async function clearSpaceIconImage(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { spaceId: string; tenantId: string; userId: string },
): Promise<void> {
  await requireSpaceManage(fga, args.userId, args.spaceId)
  await db.tx(async (tx) => {
    const [old] = await tx<{ icon_image_key: string | null }[]>`SELECT icon_image_key FROM space_settings WHERE space_id = ${args.spaceId} FOR UPDATE`
    await tx`UPDATE space_settings SET icon_image_key = NULL, icon_image_content_type = NULL, updated_at = now() WHERE space_id = ${args.spaceId}`
    if (old?.icon_image_key) await enqueueStoragePurge(tx, { tenantId: args.tenantId, kind: 'space_icon', s3Key: old.icon_image_key })
  })
  emit({ type: 'space.updated', tenantId: args.tenantId, spaceId: args.spaceId, actorId: args.userId })
}

// The row half of deleteSpace, run in the caller's transaction (account erasure reuses it).
// No authorization here: callers check access, delete FGA tuples first, and fire the returned
// search-outbox entries after commit. `pages` is every page of the space.
export async function deleteSpaceRowsInTx(
  tx: Sql,
  args: { tenantId: string; spaceId: string; pages: { id: string; tenant_id: string }[] },
): Promise<{ id: string; tenantId: string; pageId: string }[]> {
  const { pages } = args
  const outboxEntries: { id: string; tenantId: string; pageId: string }[] = []
  for (const page of pages) {
    const oid = await enqueueOutbox(tx, { tenantId: page.tenant_id, pageId: page.id, operation: 'delete' })
    outboxEntries.push({ id: oid, tenantId: page.tenant_id, pageId: page.id })
  }
  // Row cleanup only, since pin and assignment display already ignore orphans.
  await deletePinsForResources(tx, [args.spaceId, ...pages.map((p) => p.id)])
  await sweepWatchesForResources(tx, [args.spaceId, ...pages.map((p) => p.id)])
  await tx`DELETE FROM role_assignments WHERE (resource_type = 'space' AND resource_id = ${args.spaceId})
           OR (resource_type = 'page' AND resource_id = ANY(${pages.map((p) => p.id)}))`
  // Purge keys come from the DELETE's RETURNING. An earlier read could miss new rows.
  const pageIds = pages.map((p) => p.id)
  if (pageIds.length > 0) {
    const purgedAttachments = await tx<{ tenant_id: string; s3_key: string }[]>`
      DELETE FROM attachments WHERE page_id = ANY(${pageIds}) RETURNING tenant_id, s3_key
    `
    for (const a of purgedAttachments) {
      await enqueueStoragePurge(tx, { tenantId: a.tenant_id, kind: 'attachment', s3Key: a.s3_key })
    }
    // Explicit delete: namespace tenants (`ns_<tenant>`) have no foreign keys to cascade.
    await tx`DELETE FROM pages WHERE id = ANY(${pageIds})`
  }
  // The icon is deleted explicitly too, so its purge key comes from RETURNING like the others.
  const [iconRow] = await tx<{ icon_image_key: string | null }[]>`
    DELETE FROM space_settings WHERE space_id = ${args.spaceId} RETURNING icon_image_key
  `
  if (iconRow?.icon_image_key) {
    await enqueueStoragePurge(tx, { tenantId: args.tenantId, kind: 'space_icon', s3Key: iconRow.icon_image_key })
  }
  await tx`DELETE FROM spaces WHERE id = ${args.spaceId}`
  return outboxEntries
}

// Delete a space and all its pages. FGA tuples go first, then rows and search-outbox entries in one
// transaction. The outbox makes index cleanup survive a Meilisearch outage.
export async function deleteSpace(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { tenantId: string; spaceId: string; userId: string },
): Promise<void> {
  const canManage = await check(fga, `user:${args.userId}`, 'manage', { type: 'space', id: args.spaceId })
  if (!canManage) throw Object.assign(new Error('forbidden'), { statusCode: 403 })

  const pages = await db.sql<{ id: string; tenant_id: string }[]>`
    SELECT id, tenant_id FROM pages WHERE space_id = ${args.spaceId}
  `
  // A page in another space may still take its privacy from a tuple into this one.
  const [planRow] = await pool<[TenantPlanRow?]>`SELECT ${pool(TENANT_PLAN_COLUMNS)} FROM tenants WHERE id = ${args.tenantId}`
  await rescuePagesPointingInto(db, fga, driver, {
    tenant: { id: args.tenantId, plan: planRow ? resolveTenantPlan(planRow).plan : '' },
    doomedIds: pages.map((p) => p.id), actor: `user:${args.userId}`,
  })
  for (const { id } of pages) await deleteObjectTuples(fga, `page:${id}`)
  await deleteObjectTuples(fga, `space:${args.spaceId}`)

  let outboxEntries: { id: string; tenantId: string; pageId: string }[] = []
  await db.tx(async (tx) => {
    outboxEntries = await deleteSpaceRowsInTx(tx, { tenantId: args.tenantId, spaceId: args.spaceId, pages })
  })

  for (const e of outboxEntries) {
    processOutboxAsync(driver, e.id, { tenantId: e.tenantId, pageId: e.pageId, operation: 'delete' })
  }
  emit({ type: 'space.deleted', tenantId: args.tenantId, spaceId: args.spaceId, actorId: args.userId })
}

// Rename a space. Requires manage, like delete and cross-space moves.
export async function updateSpace(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { spaceId: string; userId: string; name: string; driver?: SearchDriver },
): Promise<Space> {
  const canManage = await check(fga, `user:${args.userId}`, 'manage', { type: 'space', id: args.spaceId })
  if (!canManage) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  const name = displayName(args.name, 'name')
  // The home page's title is the space name ("Home" is only a UI label), so a rename updates and
  // reindexes it in the same transaction.
  let outboxId: string | null = null
  let homeId: string | null = null
  const row = await db.tx(async (tx) => {
    const [r] = await tx<(SpaceRow & { home_page_id: string | null })[]>`
      UPDATE spaces SET name = ${name} WHERE id = ${args.spaceId} RETURNING id, tenant_id, name, created_at, home_page_id`
    if (!r) throw Object.assign(new Error('not found'), { statusCode: 404 })
    if (r.home_page_id) {
      const [updated] = await tx<{ id: string }[]>`
        UPDATE pages SET title = ${name}, updated_at = now()
        WHERE id = ${r.home_page_id} AND deleted_at IS NULL RETURNING id`
      if (updated) {
        homeId = updated.id
        outboxId = await enqueueOutbox(tx, { tenantId: r.tenant_id, pageId: updated.id, operation: 'upsert' })
      }
    }
    return r
  })
  if (outboxId && homeId && args.driver) {
    processOutboxAsync(args.driver, outboxId, { tenantId: row.tenant_id, pageId: homeId, operation: 'upsert' })
  }
  emit({ type: 'space.updated', tenantId: row.tenant_id, spaceId: row.id, actorId: args.userId })
  return toSpace(row)
}

// ── per-space access grant/revoke/list ────────────────────────────────────
// A space grant flows to every published page in the space and can only widen access. A page cannot
// be made more private than its space (drafts cover that). Grantees are members (user:<sub>) or
// groups (group:<id>#member), and share links and wildcards cannot be granted here.
// `moderate` → space#moderator (revert/freeze/patrol and page edit, without manage).
// `manageAccess` → space#access_manager, the membership capability. Built-in only and admin-class,
// so a holder cannot appoint another holder.
export type SpaceCapability = 'view' | 'comment' | 'edit' | 'moderate' | 'manage' | 'manageAccess' | 'delete' | 'share' | 'settings'
// Capabilities a direct (built-in) grant may name. This route has no entitlement gate, so finer
// capabilities (manageAccess, delete, share, settings) are only reachable through custom roles.
export const SPACE_CAPS: SpaceCapability[] = ['view', 'comment', 'edit', 'moderate', 'manage']
// FGA relation → capability. Member edit grants write `editor_member`. `editor` holds edit share
// links, and is kept here so legacy member tuples in unmigrated stores still list. The forward
// mapping lives in space-grant-expansion.ts, shared with custom-role assignment.
export const RELATION_TO_CAP: Record<string, SpaceCapability> = { viewer: 'view', commenter: 'comment', editor: 'edit', editor_member: 'edit', moderator: 'moderate', manager: 'manage', access_manager: 'manageAccess', deleter: 'delete', sharer: 'share', settings_editor: 'settings' }

// A member view grant writes both `viewer` (pages inherit it) and `viewer_member` (templates inherit
// it, so guests of a shared space never see its templates). Revoke deletes the same pair.
const spaceGrantTuples = spaceGrantTuplesFor

// Granting to an IdP group requires the `customRoles` entitlement, the same gate as custom-role
// assignment. Grants to users are not gated, and self-hosted installs are entitled to everything.
function requireGroupGrantEntitlement(grantee: string, plan: string | undefined): void {
  if (!/^group:/.test(grantee)) return
  if (resolveEntitlements(plan ?? 'free').customRoles) return
  throw Object.assign(new Error('conferring a role on an IdP group requires an upgrade'), {
    statusCode: 403, code: 'upgrade_required',
  })
}

function validateSpaceGrant(grantee: string, capability: string): asserts capability is SpaceCapability {
  if (!SPACE_CAPS.includes(capability as SpaceCapability)) {
    throw Object.assign(new Error(`relation must be one of: ${SPACE_CAPS.join(', ')} (anything finer is composed as a role)`), { statusCode: 400 })
  }
  if (!/^user:[^*\s]+$/.test(grantee) && !/^group:[^\s]+#member$/.test(grantee)) {
    throw Object.assign(new Error('grantee must be user:<sub> or group:<id>#member'), { statusCode: 400 })
  }
}

async function requireSpaceManage(fga: OpenFgaClient, userId: string, spaceId: string): Promise<void> {
  const canManage = await check(fga, `user:${userId}`, 'manage', { type: 'space', id: spaceId })
  if (!canManage) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
}

// Whether a membership call needs `manage`, where `manageAccess` would otherwise do. manageAccess runs the roster
// of readers and editors. It cannot appoint or remove a moderator, a manager, or another access
// manager. The question is whether the call moves an admin-class relation, whether or not it names
// one: `replace` sweeps everything the target held, including an owner's rowless manager tuple.
export function spaceCallMovesAdminClass(
  capabilities: readonly string[],
  replace?: boolean,
  /** What the target principal holds in this space, read from the tuple store. */
  targetHolds?: readonly string[],
): boolean {
  // manageAccess is already in ADMIN_CLASS_ROLE_CAPS, and `manage` is not a role capability.
  const isAdminClass = (c: string) => ADMIN_CLASS_ROLE_CAPS.has(c as never) || c === 'manage'
  if (capabilities.some(isAdminClass)) return true
  if (replace !== true) return false
  // A replace is allowed when the target holds nothing admin-class, so viewer → editor needs no
  // revoke. `targetHolds` must come from tuples because the creator's manager tuple
  // has no row in role_assignments. If absent, assume admin-class (fail closed).
  return (targetHolds ?? ['manage']).some(isAdminClass)
}

/** What a principal holds in this space, read from tuples (including grants with no row). */
export async function spaceCapsHeldBy(fga: OpenFgaClient, spaceId: string, principal: string): Promise<string[]> {
  const held: string[] = []
  for (const key of await readObjectTuples(fga, `space:${spaceId}`)) {
    if (key.user !== principal) continue
    const cap = RELATION_TO_CAP[key.relation]
    if (cap) held.push(cap)
  }
  return held
}

async function requireSpaceAccessAuthority(
  fga: OpenFgaClient, userId: string, spaceId: string,
  opts: { capabilities: readonly string[]; replace?: boolean; grantee?: string; sweeps?: boolean },
): Promise<void> {
  // A grant always replaces: sweepOtherSpaceRoles removes the target's other roles afterwards, so
  // `sweeps` callers are treated as `replace` even without the flag.
  const replaces = opts.replace === true || opts.sweeps === true
  // Read the target only when the answer depends on it.
  const needsTarget = replaces
    && !opts.capabilities.some((c) => ADMIN_CLASS_ROLE_CAPS.has(c as never) || c === 'manage')
  const targetHolds = needsTarget && opts.grantee ? await spaceCapsHeldBy(fga, spaceId, opts.grantee) : undefined
  if (spaceCallMovesAdminClass(opts.capabilities, replaces, targetHolds)) return requireSpaceManage(fga, userId, spaceId)
  const ok = await check(fga, `user:${userId}`, 'manageAccess', { type: 'space', id: spaceId })
  if (!ok) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
}

// Admin console spaces overview (tenant#admin). grantCount counts direct grants only.
// Bounded because each row costs one FGA tuple read.
export const ADMIN_SPACES_PAGE_LIMIT = 200

export async function listAdminSpaces(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; userId: string },
): Promise<{ id: string; name: string; pageCount: number; grantCount: number }[]> {
  await requireTenantAdmin(fga, args.userId, args.tenantId)
  const rows = await db.sql<{ id: string; name: string; page_count: number }[]>`
    SELECT s.id, s.name, count(p.id)::int AS page_count
    FROM spaces s LEFT JOIN pages p ON p.space_id = s.id
    -- Personal spaces are private to their owner, even from admins.
    WHERE s.personal_owner_sub IS NULL
    GROUP BY s.id, s.name ORDER BY s.created_at, s.id LIMIT ${ADMIN_SPACES_PAGE_LIMIT}
  `
  const out: { id: string; name: string; pageCount: number; grantCount: number }[] = []
  for (const r of rows) {
    // readObjectTuples pages through all tuples, since a truncated read would under-count.
    const grantees = new Set<string>()
    for (const key of await readObjectTuples(fga, `space:${r.id}`)) {
      if (!(key.relation in RELATION_TO_CAP)) continue
      if (!/^user:[^*\s]+$/.test(key.user) && !/^group:[^\s]+#member$/.test(key.user)) continue
      grantees.add(key.user)
    }
    out.push({ id: r.id, name: r.name, pageCount: r.page_count, grantCount: grantees.size })
  }
  return out
}

// Admin list of public spaces (those with `space:S#viewer@user:*`). Non-admins get 404. The
// OpenFGA store is shared across tenants, so the SELECT keeps only this tenant's spaces. Reachability
// also depends on the tenant's `public_enabled` switch. `truncated` is set when the cap cuts the list.
// `limit` is for tests.
export const ADMIN_PUBLIC_LIST_LIMIT = ADMIN_SPACES_PAGE_LIMIT

export async function listAdminPublicSpaces(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; userId: string; limit?: number },
): Promise<{ spaces: { id: string; name: string }[]; truncated: boolean }> {
  await requireTenantAdminOr404(fga, args.userId, args.tenantId)
  const limit = args.limit ?? ADMIN_PUBLIC_LIST_LIMIT
  const ids = [...new Set(
    (await readUserTuplesByType(fga, 'user:*', 'space:', 'viewer')).map((t) => t.object.slice('space:'.length)),
  )]
  if (ids.length === 0) return { spaces: [], truncated: false }
  const rows = await db.sql<{ id: string; name: string }[]>`
    SELECT id, name FROM spaces WHERE id = ANY(${ids})
    ORDER BY lower(name), id LIMIT ${limit + 1}
  `
  return { spaces: rows.slice(0, limit).map((r) => ({ id: r.id, name: r.name })), truncated: rows.length > limit }
}

// Admin list of pages public in their own right (`page:P#view_base@user:*`), as opposed to via a public space.
// Same gate and tenant filter as listAdminPublicSpaces. Trashed pages are left out.
export async function listAdminPublicPages(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; userId: string; limit?: number },
): Promise<{ pages: { id: string; title: string; spaceId: string; spaceName: string }[]; truncated: boolean }> {
  await requireTenantAdminOr404(fga, args.userId, args.tenantId)
  const limit = args.limit ?? ADMIN_PUBLIC_LIST_LIMIT
  const ids = [...new Set(
    (await readUserTuplesByType(fga, 'user:*', 'page:', 'view_base')).map((t) => t.object.slice('page:'.length)),
  )]
  if (ids.length === 0) return { pages: [], truncated: false }
  const rows = await db.sql<{ id: string; title: string; space_id: string; space_name: string }[]>`
    SELECT p.id, p.title, p.space_id, s.name AS space_name
    FROM pages p JOIN spaces s ON s.id = p.space_id
    WHERE p.id = ANY(${ids}) AND p.deleted_at IS NULL
    ORDER BY lower(s.name), lower(p.title), p.id LIMIT ${limit + 1}
  `
  return {
    pages: rows.slice(0, limit).map((r) => ({ id: r.id, title: r.title, spaceId: r.space_id, spaceName: r.space_name })),
    truncated: rows.length > limit,
  }
}

// A space access change alters inheritance for every published page, so their denormalized search
// viewer sets are reindexed through the outbox. Drafts do not inherit. The FGA check at display time
// stays authoritative during reindex lag.
export async function reindexPublishedPages(db: TenantDb, driver: SearchDriver, tenantId: string, spaceId: string): Promise<void> {
  const pages = await db.sql<{ id: string }[]>`
    SELECT id FROM pages WHERE space_id = ${spaceId} AND published_at IS NOT NULL
  `
  if (pages.length === 0) return
  const entries: { id: string; pageId: string }[] = []
  await db.tx(async (tx) => {
    for (const p of pages) {
      const oid = await enqueueOutbox(tx, { tenantId, pageId: p.id, operation: 'upsert' })
      entries.push({ id: oid, pageId: p.id })
    }
  })
  for (const e of entries) processOutboxAsync(driver, e.id, { tenantId, pageId: e.pageId, operation: 'upsert' })
}

// One-time migration: copy member/group `viewer` tuples to `viewer_member` so template#view sees them.
// Idempotent. Wildcards and share links are not copied, so guests never see templates. Returns the
// number of tuples written.
export async function backfillSpaceViewerMembers(fga: OpenFgaClient, spaceIds: string[]): Promise<number> {
  const isMember = (u?: string) => !!u && (/^user:[^*\s]+$/.test(u) || /^group:[^\s]+#member$/.test(u))
  let written = 0
  for (const spaceId of spaceIds) {
    // Page through all tuples (fga.read returns ~50–100 per page) before writing.
    const viewerMembers = new Set<string>()
    const haveViewerMember = new Set<string>()
    let token: string | undefined
    do {
      const page = await fga.read({ object: `space:${spaceId}` }, token ? { continuationToken: token } : undefined)
      for (const t of page.tuples ?? []) {
        if (t.key?.relation === 'viewer' && isMember(t.key.user)) viewerMembers.add(t.key.user)
        else if (t.key?.relation === 'viewer_member' && t.key.user) haveViewerMember.add(t.key.user)
      }
      token = page.continuation_token || undefined
    } while (token)
    const toWrite = [...viewerMembers].filter((u) => !haveViewerMember.has(u))
    if (toWrite.length) {
      await writeTuples(fga, toWrite.map((user) => ({ user, relation: 'viewer_member', object: `space:${spaceId}` })))
      written += toWrite.length
    }
  }
  return written
}

// ── One principal = one role on a space ─────────────────────────────────────
//
// A manual add replaces the principal's other manual roles on the space instead of stacking, so
// changing someone's role is one call. The UI confirms the replacement, and the server enforces it.
// - Machine-owned rows (origin mapping/default) are never replaced, and the add is refused with 409.
// - Legacy grants with no role_assignments row are swept in the same pass. There is no bulk backfill, so
//   older data converges the next time that principal is edited.

// Refuse (409) before any write when the principal's current role is machine-managed.
export async function assertNoMachineSpaceRole(
  db: TenantDb,
  args: { spaceId: string; principal: string; keep: { builtinCapability?: string; builtinCapabilities?: string[]; roleId?: string } },
): Promise<void> {
  const rows = await db.sql<{ origin: string; role_id: string | null; builtin_capability: string | null }[]>`
    SELECT origin, role_id, builtin_capability FROM role_assignments
    WHERE resource_type = 'space' AND resource_id = ${args.spaceId} AND principal = ${args.principal}`
  const isKeep = (r: { role_id: string | null; builtin_capability: string | null }) =>
    (args.keep.builtinCapability !== undefined && r.builtin_capability === args.keep.builtinCapability) ||
    (args.keep.builtinCapabilities !== undefined && r.builtin_capability !== null && args.keep.builtinCapabilities.includes(r.builtin_capability)) ||
    (args.keep.roleId !== undefined && r.role_id === args.keep.roleId)
  if (rows.some((r) => !isKeep(r) && r.origin !== 'manual')) {
    throw Object.assign(new Error('the principal already holds a machine-managed role — edit the mapping instead'), { statusCode: 409 })
  }
}

// Adding a weaker role to a manager is refused with 409 unless the caller sets `replace`: dropping
// manage could lock the owner out, and ignoring the add would report a no-op as success. The UI turns the code into a confirmation prompt.
// Only direct holdings count. Tenant admins manage every space through the model, which is also how
// a space with no managers left is recovered.
export const MANAGER_REPLACEMENT_CODE = 'manager_replacement_requires_confirmation'

export async function holdsDirectSpaceManage(
  db: TenantDb, fga: OpenFgaClient, args: { spaceId: string; principal: string },
): Promise<boolean> {
  const rows = await db.sql`
    SELECT 1 FROM role_assignments WHERE resource_type = 'space' AND resource_id = ${args.spaceId}
      AND principal = ${args.principal} AND builtin_capability = 'manage' LIMIT 1`
  if (rows.length) return true
  // createSpace writes the creator's `manager` tuple with no row, so check tuples too.
  // one principal on one object is bounded by the type's relation count.
  const { tuples } = await fga.read({ user: args.principal, object: `space:${args.spaceId}` })
  return (tuples ?? []).some((t) => t.key?.relation === 'manager')
}

export async function assertManagerReplacementConfirmed(
  db: TenantDb, fga: OpenFgaClient,
  args: { spaceId: string; principal: string; keepCaps: readonly string[]; replace?: boolean },
): Promise<void> {
  if (args.replace) return
  if (args.keepCaps.includes('manage')) return // assigning manager itself is not a demotion
  if (!(await holdsDirectSpaceManage(db, fga, args))) return
  throw Object.assign(new Error('the principal is a manager of this space — confirm the replacement to demote them'), {
    statusCode: 409, code: MANAGER_REPLACEMENT_CODE,
  })
}

// Runs after the new row is written, so there is no access gap. Removes every other manual row, then
// any legacy rowless capability the remaining rows do not cover.
export async function sweepOtherSpaceRoles(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: {
    spaceId: string; tenantId: string; userId: string; principal: string;
    keep: { builtinCapability?: string; builtinCapabilities?: string[]; roleId?: string }; keepCaps: string[]; plan?: string;
    // Set only after assertManagerReplacementConfirmed. Otherwise `manage` is never swept.
    replaceManage?: boolean;
  },
): Promise<void> {
  const rows = await db.sql<{ id: string; origin: string; role_id: string | null; builtin_capability: string | null }[]>`
    SELECT id, origin, role_id, builtin_capability FROM role_assignments
    WHERE resource_type = 'space' AND resource_id = ${args.spaceId} AND principal = ${args.principal}`
  const isKeep = (r: { role_id: string | null; builtin_capability: string | null }) =>
    (args.keep.builtinCapability !== undefined && r.builtin_capability === args.keep.builtinCapability) ||
    (args.keep.builtinCapabilities !== undefined && r.builtin_capability !== null && args.keep.builtinCapabilities.includes(r.builtin_capability)) ||
    (args.keep.roleId !== undefined && r.role_id === args.keep.roleId)
  // `manage` is exempt unless confirmed, so an unrelated add cannot lock out a manager.
  const others = rows.filter((r) => !isKeep(r) && r.origin === 'manual' && (args.replaceManage || r.builtin_capability !== 'manage'))
  const { unassignRoleInTx } = await import('./roles.js')
  let changed = false
  for (const r of others) {
    await unassignRoleInTx(db, fga, driver, {
      tenant: { id: args.tenantId, plan: args.plan ?? '' },
      assignmentId: r.id,
      actorSub: args.userId,
      // built-in grants keep their space.access_* audit action
      ...(r.builtin_capability !== null ? { auditAction: 'space.access_revoked' } : {}),
      skipAudit: args.plan === undefined,
    })
  }
  // Legacy rowless tuples beyond the kept role go, unless a remaining row covers them.
  // unassignRoleInTx already reindexed for removed rows.
  changed = false
  // one principal on one object is bounded by the type's relation count (~15).
  const { tuples } = await fga.read({ user: args.principal, object: `space:${args.spaceId}` })
  // Group existing tuples by capability via the expansion, so a view grant also removes
  // `viewer_member` (absent from RELATION_TO_CAP, but it still confers view).
  const held = new Set((tuples ?? []).map((t) => t.key?.relation ?? ''))
  const heldByCap = new Map<string, { user: string; relation: string; object: string }[]>()
  for (const rel of held) {
    const cap = RELATION_TO_CAP[rel]
    if (!cap) continue
    // Only tuples that exist: deleting a missing tuple is an FGA error.
    heldByCap.set(cap, spaceGrantTuples(args.principal, cap as SpaceCapability, args.spaceId).filter((t) => held.has(t.relation)))
  }
  for (const [cap, heldTuples] of heldByCap) {
    if (args.keepCaps.includes(cap)) continue
    // A rowless `manage` is the creator's owner tuple. Sweep it only on a confirmed replacement.
    if (cap === 'manage' && !args.replaceManage) continue
    const covering = await db.sql`
      SELECT 1 FROM role_assignments a LEFT JOIN roles r ON r.id = a.role_id
      WHERE a.resource_type = 'space' AND a.resource_id = ${args.spaceId} AND a.principal = ${args.principal}
        AND ${cap} = ANY(COALESCE(r.capabilities, ARRAY[a.builtin_capability])) LIMIT 1`
    if (covering.length === 0) {
      // Audited like a row-based removal, because demoting the creator is the largest change this makes.
      await db.tx(async (tx) => {
        if (args.plan !== undefined) {
          await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, {
            actor: `user:${args.userId}`, action: 'space.access_revoked', target: `space:${args.spaceId}`,
          })
        }
        await deleteTuples(fga, heldTuples)
      })
      changed = true
    }
  }
  if (changed) await reindexPublishedPages(db, driver, args.tenantId, args.spaceId)
}

export async function grantSpaceAccess(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  // `groupName` is display only. The grantee id derived from it is authoritative.
  args: { spaceId: string; tenantId: string; userId: string; grantee: string; capability: string; plan?: string; replace?: boolean; groupName?: string },
): Promise<void> {
  validateSpaceGrant(args.grantee, args.capability)
  requireGroupGrantEntitlement(args.grantee, args.plan)
  await requireSpaceAccessAuthority(fga, args.userId, args.spaceId, { capabilities: [args.capability], replace: args.replace, grantee: args.grantee, sweeps: true })
  // Built-in grants are role assignments too, so they share the reference count that protects
  // overlapping grants on revoke. The audit action stays `space.access_granted`.
  const { assignRoleInTx } = await import('./roles.js')
  // A mapping-owned row is refused, so the 'ignore' duplicate path cannot silently adopt it.
  const [held] = await db.sql<{ origin: string }[]>`
    SELECT origin FROM role_assignments
    WHERE builtin_capability = ${args.capability} AND resource_type = 'space' AND resource_id = ${args.spaceId} AND principal = ${args.grantee}`
  if (held?.origin === 'mapping') {
    throw Object.assign(new Error('managed by a group mapping — edit the mapping instead'), { statusCode: 409 })
  }
  await assertNoMachineSpaceRole(db, { spaceId: args.spaceId, principal: args.grantee, keep: { builtinCapability: args.capability } })
  await assertManagerReplacementConfirmed(db, fga, { spaceId: args.spaceId, principal: args.grantee, keepCaps: [args.capability], replace: args.replace })
  await assignRoleInTx(db, fga, driver, {
    tenant: { id: args.tenantId, plan: args.plan ?? '' },
    roleId: null,
    builtinCapability: args.capability,
    capabilities: [args.capability as never],
    resourceType: 'space',
    resourceId: args.spaceId,
    principal: args.grantee,
    groupName: args.groupName,
    actorSub: args.userId,
    onDuplicate: 'ignore',
    auditAction: 'space.access_granted',
    skipAudit: args.plan === undefined,
  })
  await sweepOtherSpaceRoles(db, fga, driver, {
    spaceId: args.spaceId, tenantId: args.tenantId, userId: args.userId, principal: args.grantee,
    keep: { builtinCapability: args.capability }, keepCaps: [args.capability], plan: args.plan, replaceManage: args.replace,
  })
  emit({ type: 'space.access_granted', tenantId: args.tenantId, spaceId: args.spaceId, grantee: args.grantee, relation: args.capability, actorId: args.userId })
}

// Composite grant for a built-in role name that bundles several capabilities (editor = edit +
// comment), in one transaction followed by one sweep. Bundles come from builtinBundle in roles.ts.
const sameCapSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join(',') === [...b].sort().join(',')

export async function grantSpaceAccessComposite(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { spaceId: string; tenantId: string; userId: string; grantee: string; capabilities: string[]; plan?: string; replace?: boolean; groupName?: string },
): Promise<void> {
  for (const cap of args.capabilities) validateSpaceGrant(args.grantee, cap)
  requireGroupGrantEntitlement(args.grantee, args.plan) // the composite noun takes the same gate
  // Only defined bundles are accepted. An arbitrary list would bypass the one-role rule.
  const { builtinBundle } = await import('./roles.js')
  const allowed = [...new Set(Object.values(RELATION_TO_CAP))].map((c) => builtinBundle(c)).filter((b) => b.length > 1)
  if (!allowed.some((b) => sameCapSet(b, args.capabilities))) {
    throw Object.assign(new Error('unknown composite grant'), { statusCode: 400 })
  }
  await requireSpaceAccessAuthority(fga, args.userId, args.spaceId, { capabilities: args.capabilities, replace: args.replace, grantee: args.grantee, sweeps: true })
  // mapping-owned rows on any capability are refused, as in the single grant
  const held = await db.sql<{ origin: string; builtin_capability: string | null }[]>`
    SELECT origin, builtin_capability FROM role_assignments
    WHERE resource_type = 'space' AND resource_id = ${args.spaceId} AND principal = ${args.grantee}
      AND builtin_capability = ANY(${args.capabilities})`
  if (held.some((h) => h.origin === 'mapping')) {
    throw Object.assign(new Error('managed by a group mapping — edit the mapping instead'), { statusCode: 409 })
  }
  await assertNoMachineSpaceRole(db, { spaceId: args.spaceId, principal: args.grantee, keep: { builtinCapabilities: args.capabilities } })
  await assertManagerReplacementConfirmed(db, fga, { spaceId: args.spaceId, principal: args.grantee, keepCaps: args.capabilities, replace: args.replace })
  const { assignBuiltinCompositeInTx } = await import('./roles.js')
  await assignBuiltinCompositeInTx(db, fga, driver, {
    tenant: { id: args.tenantId, plan: args.plan ?? '' },
    spaceId: args.spaceId, principal: args.grantee, actorSub: args.userId,
    capabilities: args.capabilities,
    groupName: args.groupName,
    auditAction: 'space.access_granted',
    skipAudit: args.plan === undefined,
  })
  await sweepOtherSpaceRoles(db, fga, driver, {
    spaceId: args.spaceId, tenantId: args.tenantId, userId: args.userId, principal: args.grantee,
    keep: { builtinCapabilities: args.capabilities }, keepCaps: args.capabilities, plan: args.plan, replaceManage: args.replace,
  })
  for (const cap of args.capabilities) {
    emit({ type: 'space.access_granted', tenantId: args.tenantId, spaceId: args.spaceId, grantee: args.grantee, relation: cap, actorId: args.userId })
  }
}

// Mirror of grantSpaceAccessComposite. Revokes all capabilities of a bundle in one transaction, so
// a partial failure cannot leave an "editor" able to comment.
export async function revokeSpaceAccessComposite(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { spaceId: string; tenantId: string; userId: string; grantee: string; capabilities: string[]; plan?: string },
): Promise<{ stillCovered: { capability: string; via?: string }[] }> {
  for (const cap of args.capabilities) validateSpaceGrant(args.grantee, cap)
  // Same bundle allowlist as the composite grant.
  const { builtinBundle, unassignRoleTxCore } = await import('./roles.js')
  const allowed = [...new Set(Object.values(RELATION_TO_CAP))].map((c) => builtinBundle(c)).filter((b) => b.length > 1)
  if (!allowed.some((b) => sameCapSet(b, args.capabilities))) {
    throw Object.assign(new Error('unknown composite revoke'), { statusCode: 400 })
  }
  await requireSpaceAccessAuthority(fga, args.userId, args.spaceId, { capabilities: args.capabilities })
  const rows = await db.sql<{ id: string; origin: string; builtin_capability: string }[]>`
    SELECT id, origin, builtin_capability FROM role_assignments
    WHERE resource_type = 'space' AND resource_id = ${args.spaceId} AND principal = ${args.grantee}
      AND builtin_capability = ANY(${args.capabilities})`
  // Mapping-owned rows on any capability are refused before anything is deleted.
  if (rows.some((r) => r.origin === 'mapping')) {
    throw Object.assign(new Error('managed by a group mapping — delete the mapping instead'), { statusCode: 409 })
  }
  // The delete set is decided from live tuples. A row may own no tuples, and deleting
  // a missing tuple is an FGA error that rolls the transaction back.
  // one principal on one object is bounded by the type's relation count.
  const { tuples: heldTuples } = await fga.read({ user: args.grantee, object: `space:${args.spaceId}` })
  const heldRelations = new Set((heldTuples ?? []).map((t) => t.key?.relation ?? ''))
  // Track which capabilities changed and what still covers the rest. Events are emitted only for
  // changes, and a call that changes nothing is refused.
  const changedCaps = new Set<string>(rows.map((r) => r.builtin_capability))
  // Capabilities whose tuples were deleted, i.e. actual access lost.
  const lostCaps = new Set<string>()
  const stillCovered: { capability: string; via?: string }[] = []
  await db.tx(async (tx) => {
    for (const row of rows) {
      // The core's toDelete is ignored. The delete set is recomputed below from live tuples.
      await unassignRoleTxCore(tx, {
        tenant: { id: args.tenantId, plan: args.plan ?? '' }, assignmentId: row.id, actorSub: args.userId,
        auditAction: 'space.access_revoked', skipAudit: args.plan === undefined,
        // Lets the core skip the revoke audit when the tuple is already gone.
        heldRelations,
      })
    }
    const toDelete: { user: string; relation: string; object: string }[] = []
    // For each capability: keep it if a remaining row confers it, otherwise delete the tuples that exist.
    let sweptRowless = false
    for (const cap of args.capabilities) {
      const covering = await tx<{ via: string }[]>`
        SELECT COALESCE(r.name, a.builtin_capability) AS via FROM role_assignments a LEFT JOIN roles r ON r.id = a.role_id
        WHERE a.resource_type = 'space' AND a.resource_id = ${args.spaceId} AND a.principal = ${args.grantee}
          AND ${cap} = ANY(COALESCE(r.capabilities, ARRAY[a.builtin_capability]))`
      if (covering.length > 0) { stillCovered.push({ capability: cap, via: covering[0].via }); continue }
      const present = spaceGrantTuples(args.grantee, cap as SpaceCapability, args.spaceId).filter((t) => heldRelations.has(t.relation))
      if (present.length === 0) continue
      if (!rows.some((r) => r.builtin_capability === cap)) sweptRowless = true
      changedCaps.add(cap)
      lostCaps.add(cap)
      toDelete.push(...present)
    }
    if (sweptRowless && args.plan !== undefined) {
      // rowless removals have no row audit of their own
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.userId}`, action: 'space.access_revoked', target: `space:${args.spaceId}` })
    }
    // One delete, last in the transaction, so a failure rolls back the row deletions too.
    if (toDelete.length) await deleteTuples(fga, toDelete)
  })
  // Nothing changed: refuse and name what still grants access.
  if (changedCaps.size === 0) {
    throw Object.assign(new Error('still granted by another assignment'), {
      statusCode: 409, code: 'still_covered', coveredBy: [...new Set(stillCovered.map((s) => s.via))],
    })
  }
  void sweepUnviewableWatches(db, fga, [args.spaceId]).catch(() => {})
  await reindexPublishedPages(db, driver, args.tenantId, args.spaceId)
  for (const cap of args.capabilities) {
    if (lostCaps.has(cap)) emit({ type: 'space.access_revoked', tenantId: args.tenantId, spaceId: args.spaceId, grantee: args.grantee, relation: cap, actorId: args.userId })
  }
  return { stillCovered }
}

export async function revokeSpaceAccess(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  // `groupName` is display only. The grantee id derived from it is authoritative.
  args: { spaceId: string; tenantId: string; userId: string; grantee: string; capability: string; plan?: string; replace?: boolean; groupName?: string },
): Promise<{ stillCovered: { capability: string; via?: string }[] }> {
  validateSpaceGrant(args.grantee, args.capability)
  // Admin-class capabilities and `replace` require `manage`.
  await requireSpaceAccessAuthority(fga, args.userId, args.spaceId, { capabilities: [args.capability], replace: args.replace, grantee: args.grantee })
  // Revoke through the row when there is one, so the reference count keeps tuples another
  // assignment still needs.
  const { unassignRoleInTx } = await import('./roles.js')
  const [row] = await db.sql<{ id: string; origin: string }[]>`
    SELECT id, origin FROM role_assignments
    WHERE builtin_capability = ${args.capability} AND resource_type = 'space' AND resource_id = ${args.spaceId} AND principal = ${args.grantee}`
  // Mapping-owned rows are removed by deleting the mapping.
  if (row?.origin === 'mapping') {
    throw Object.assign(new Error('managed by a group mapping — delete the mapping instead'), { statusCode: 409 })
  }
  let stillCovered: { capability: string; via?: string }[] = []
  // Revoking an already-absent rowless grant succeeds but emits no audit entry or event.
  let removedLeaves = true
  if (row) {
    const r = await unassignRoleInTx(db, fga, driver, {
      tenant: { id: args.tenantId, plan: args.plan ?? '' },
      assignmentId: row.id, actorSub: args.userId,
      auditAction: 'space.access_revoked', skipAudit: args.plan === undefined,
    })
    stillCovered = r.stillCovered
  } else {
    // Legacy grant with no row. If another assignment still confers the capability, the tuples stay.
    const covering = await db.sql<{ via: string }[]>`
      SELECT COALESCE(r.name, a.builtin_capability) AS via FROM role_assignments a LEFT JOIN roles r ON r.id = a.role_id
      WHERE a.resource_type = 'space' AND a.resource_id = ${args.spaceId} AND a.principal = ${args.grantee}
        AND ${args.capability} = ANY(COALESCE(r.capabilities, ARRAY[a.builtin_capability]))`
    // Nothing would change, so refuse (409) and name the covering assignment.
    if (covering.length > 0) {
      throw Object.assign(new Error('still granted by another assignment'), {
        statusCode: 409, code: 'still_covered', coveredBy: covering.map((c) => c.via),
      })
    }
    // An already-absent grant is a success (e.g. a promotion already removed the viewer tuple).
    // Delete only tuples that exist: `view` has two (viewer + viewer_member), older grants may hold
    // only one, and the FGA batch would fail on the missing one.
    // one principal on one object is bounded by the type's relation count.
    const { tuples: heldTuples } = await fga.read({ user: args.grantee, object: `space:${args.spaceId}` })
    const held = new Set((heldTuples ?? []).map((t) => t.key?.relation ?? ''))
    const present = spaceGrantTuples(args.grantee, args.capability, args.spaceId).filter((t) => held.has(t.relation))
    removedLeaves = present.length > 0
    if (removedLeaves) {
      await db.tx(async (tx) => {
        if (args.plan !== undefined) {
          await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.userId}`, action: 'space.access_revoked', target: `space:${args.spaceId}` })
        }
        // No catch: the set came from live tuples, so a failure here is real (e.g. a concurrent write).
        await deleteTuples(fga, present)
      })
      await reindexPublishedPages(db, driver, args.tenantId, args.spaceId)
    }
  }
  // Best-effort: drop watches on the space for watchers who can no longer view it.
  void sweepUnviewableWatches(db, fga, [args.spaceId]).catch(() => {})
  // Emit only if access was actually lost, since consumers mirroring permissions act on this event.
  if (removedLeaves && !stillCovered.some((c) => c.capability === args.capability)) {
    emit({ type: 'space.access_revoked', tenantId: args.tenantId, spaceId: args.spaceId, grantee: args.grantee, relation: args.capability, actorId: args.userId })
  }
  return { stillCovered }
}

/** How many of a space's tuples one access read may take. */
export const SPACE_ACCESS_PAGE_SIZE = 100

export interface SpaceAccessRow {
  grantee: string; capability: SpaceCapability; groupName?: string; groupUnconfirmed?: boolean
  displayName?: string | null; managed?: boolean; revocable?: boolean; changeable?: boolean
}
export interface SpaceAccessPage { grants: SpaceAccessRow[]; nextCursor: string | null }

export async function listSpaceAccess(
  fga: OpenFgaClient,
  db: TenantDb,
  args: { spaceId: string; tenantId: string; userId: string; cursor?: string; pageSize?: number },
): Promise<SpaceAccessPage> {
  await requireSpaceAccessAuthority(fga, args.userId, args.spaceId, { capabilities: [] })
  // Paged by the store's continuation token at an explicit size. Filters run after the read, so a
  // page can be empty while more follow. Callers walk on nextCursor (see listAllSpaceAccess).
  const { tuples, nextCursor } = await readObjectTuplesPage(fga, `space:${args.spaceId}`, {
    pageSize: args.pageSize ?? SPACE_ACCESS_PAGE_SIZE,
    ...(args.cursor ? { cursor: args.cursor } : {}),
  })
  // Resolve group grantee ids back to names for display (groupFgaId is one-way).
  const byId = groupNameByFgaId(args.tenantId, await knownGroupNames(db))
  // Names typed for groups the IdP has not reported yet are marked unconfirmed.
  const confirmed = await confirmedGroupNames(db)
  // Mapping-owned rows are flagged so the UI hides revoke (the server refuses it anyway).
  const managed = new Set((await db.sql<{ builtin_capability: string; principal: string }[]>`
    SELECT builtin_capability, principal FROM role_assignments
    WHERE resource_type = 'space' AND resource_id = ${args.spaceId} AND origin = 'mapping' AND builtin_capability IS NOT NULL`)
    .map((r) => `${r.principal} ${r.builtin_capability}`))
  // Tuples from a custom role's expansion are hidden so the role is not also listed as separate
  // built-in grants, unless a built-in row owns the same capability. `manage` is never hidden: it may
  // be the creator's rowless owner tuple.
  const customOwned = new Set<string>()
  const builtinOwned = new Set<string>()
  for (const r of await db.sql<{ principal: string; caps: string[] | null; builtin_capability: string | null }[]>`
    SELECT a.principal, COALESCE(r.capabilities, ARRAY[a.builtin_capability]) AS caps, a.builtin_capability
    FROM role_assignments a LEFT JOIN roles r ON r.id = a.role_id
    WHERE a.resource_type = 'space' AND a.resource_id = ${args.spaceId}`) {
    for (const c of r.caps ?? []) (r.builtin_capability != null ? builtinOwned : customOwned).add(`${r.principal} ${c}`)
  }
  // Per-row `revocable`: an access manager sees admin-class rows but cannot revoke them.
  const callerIsManager = await check(fga, `user:${args.userId}`, 'manage', { type: 'space', id: args.spaceId })
  const out: { grantee: string; capability: SpaceCapability; groupName?: string; groupUnconfirmed?: boolean; displayName?: string | null; managed?: boolean; revocable?: boolean; changeable?: boolean }[] = []
  for (const key of tuples) {
    if (!(key.relation in RELATION_TO_CAP)) continue
    // Direct member/group grants only, never share links, user:*, or the tenant link.
    if (!/^user:[^*\s]+$/.test(key.user) && !/^group:[^\s]+#member$/.test(key.user)) continue
    const groupName = resolveGroupName(key.user, byId)
    const cap = RELATION_TO_CAP[key.relation]!
    if (cap !== 'manage' && customOwned.has(`${key.user} ${cap}`) && !builtinOwned.has(`${key.user} ${cap}`)) continue
    out.push({
      grantee: key.user, capability: cap,
      ...(groupName ? { groupName } : {}),
      ...(groupName && !confirmed.has(groupName) ? { groupUnconfirmed: true } : {}),
      ...(managed.has(`${key.user} ${cap}`) ? { managed: true } : {}),
      revocable: callerIsManager || !spaceCallMovesAdminClass([cap]),
    })
  }
  // `changeable` is per principal: a role change replaces everything the principal holds,
  // so an owner's `view` row must not offer a change. Computed from all tuples (before row filtering)
  // with the same helper the route's gate uses.
  const heldByPrincipal = new Map<string, SpaceCapability[]>()
  for (const key of tuples) {
    const cap = RELATION_TO_CAP[key.relation]
    if (cap) heldByPrincipal.set(key.user, [...(heldByPrincipal.get(key.user) ?? []), cap])
  }
  for (const g of out) {
    g.changeable = callerIsManager || !spaceCallMovesAdminClass([], true, heldByPrincipal.get(g.grantee) ?? [])
  }

  // Display names for user grantees. Safe to resolve fully because the caller already passed the
  // roster gate. Unlike /members/identities, the subs are not client-supplied. Resolved under RLS, so
  // cross-tenant subs come back null. Never an email.
  const userSubs = out.filter((g) => g.grantee.startsWith('user:') && !g.groupName).map((g) => g.grantee.slice('user:'.length))
  if (userSubs.length > 0) {
    const ids = await resolveAuthorIdentities(db, userSubs)
    for (const g of out) {
      if (g.grantee.startsWith('user:') && !g.groupName) g.displayName = ids.get(g.grantee.slice('user:'.length))?.displayName ?? null
    }
  }
  return { grants: out, nextCursor }
}

/** The whole space roster, walking every page. `pageSize` is for tests. */
export async function listAllSpaceAccess(
  fga: OpenFgaClient,
  db: TenantDb,
  args: { spaceId: string; tenantId: string; userId: string; pageSize?: number },
): Promise<SpaceAccessRow[]> {
  const out: SpaceAccessRow[] = []
  let cursor: string | undefined
  do {
    const page: SpaceAccessPage = await listSpaceAccess(fga, db, { ...args, ...(cursor ? { cursor } : {}) })
    out.push(...page.grants)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return out
}

/** One principal who reaches a space through the workspace admin tier, without a grant on it. */
export interface SpaceWorkspaceAdminRow { grantee: string; groupName?: string; displayName?: string | null; self?: true }

/**
 * Workspace admins who have access to this space through the tenant, without a grant on it
 * (`admin from tenant but not personal` in the model), shown read-only as inherited access.
 * Read from the model's tuples: the space's `tenant` edge, the `personal` marker (personal spaces
 * return none), and `tenant#admin`. Same gate as the roster.
 */
export async function listSpaceWorkspaceAdmins(
  fga: OpenFgaClient,
  db: TenantDb,
  args: { spaceId: string; tenantId: string; userId: string },
): Promise<SpaceWorkspaceAdminRow[]> {
  await requireSpaceAccessAuthority(fga, args.userId, args.spaceId, { capabilities: [] })
  const object = `space:${args.spaceId}`
  // one object, one relation. A space has exactly one `tenant` tuple.
  const { tuples: tenantEdge } = await fga.read({ relation: 'tenant', object })
  const tenants = (tenantEdge ?? []).map((t) => t.key?.user ?? '')
  if (!tenants.includes(`tenant:${args.tenantId}`)) return []
  // a fully named (user, relation, object) tuple: present once or absent.
  const { tuples: marker } = await fga.read({ user: 'user:*', relation: 'personal', object })
  if ((marker ?? []).length > 0) return []

  const principals: string[] = []
  let continuationToken: string | undefined
  do {
    const res = await fga.read({ relation: 'admin', object: `tenant:${args.tenantId}` }, { ...(continuationToken ? { continuationToken } : {}) })
    for (const t of res.tuples ?? []) {
      const u = t.key?.user ?? ''
      // `tenant#admin` is typed [user, group#member]. Skip anything else, such as a wildcard.
      if ((/^user:[^*\s]+$/.test(u) || /^group:[^\s]+#member$/.test(u)) && !principals.includes(u)) principals.push(u)
    }
    continuationToken = res.continuation_token || undefined
  } while (continuationToken)

  const byId = groupNameByFgaId(args.tenantId, await knownGroupNames(db))
  const out: SpaceWorkspaceAdminRow[] = principals.map((grantee) => {
    const groupName = resolveGroupName(grantee, byId)
    // `self` lets the UI mark the caller's own row.
    return { grantee, ...(groupName ? { groupName } : {}), ...(grantee === `user:${args.userId}` ? { self: true as const } : {}) }
  })
  // Resolved like the roster: under RLS, never an email.
  const userSubs = out.filter((r) => r.grantee.startsWith('user:')).map((r) => r.grantee.slice('user:'.length))
  if (userSubs.length > 0) {
    const ids = await resolveAuthorIdentities(db, userSubs)
    for (const r of out) {
      if (r.grantee.startsWith('user:')) r.displayName = ids.get(r.grantee.slice('user:'.length))?.displayName ?? null
    }
  }
  return out
}

// Comment audience: wildcard `space:<id>#comment_open@{share_link:*, user:*}` tuples, which page
// `comment` intersects with `view_base`. Pages inherit it from the space. No reindex: it does not
// change who can view.
async function readCommentOpen(fga: OpenFgaClient, spaceId: string): Promise<{ guests: boolean; members: boolean }> {
  // Read all pages: the wildcards may not be on the first page of a busy space.
  const tuples = await readObjectTuples(fga, `space:${spaceId}`)
  let guests = false, members = false
  for (const key of tuples) {
    if (key.relation !== 'comment_open') continue
    if (key.user === 'share_link:*') guests = true
    else if (key.user === 'user:*') members = true
  }
  return { guests, members }
}

export async function getSpaceCommentOpen(
  fga: OpenFgaClient,
  args: { spaceId: string; userId: string },
): Promise<{ guests: boolean; members: boolean }> {
  await requireSpaceManage(fga, args.userId, args.spaceId)
  return readCommentOpen(fga, args.spaceId)
}

// Idempotent: writes only missing wildcards and deletes only present ones. `guests` toggles
// `share_link:*`, `members` toggles `user:*`, and undefined leaves a field unchanged.
export async function setSpaceCommentOpen(
  fga: OpenFgaClient,
  args: { spaceId: string; userId: string; guests?: boolean; members?: boolean },
): Promise<{ guests: boolean; members: boolean }> {
  await requireSpaceManage(fga, args.userId, args.spaceId)
  const cur = await readCommentOpen(fga, args.spaceId)
  const writes: { user: string; relation: string; object: string }[] = []
  const deletes: { user: string; relation: string; object: string }[] = []
  const obj = `space:${args.spaceId}`
  const apply = (want: boolean | undefined, have: boolean, user: string) => {
    if (want === undefined || want === have) return
    ;(want ? writes : deletes).push({ user, relation: 'comment_open', object: obj })
  }
  apply(args.guests, cur.guests, 'share_link:*')
  apply(args.members, cur.members, 'user:*')
  if (deletes.length) await deleteTuples(fga, deletes)
  if (writes.length) await writeTuples(fga, writes)
  return {
    guests: args.guests ?? cur.guests,
    members: args.members ?? cur.members,
  }
}

// ── Space public toggle ──────────────────────────────────────────────────
// Writes or deletes the anonymous `space:S#viewer@user:*` tuple. Pages inherit it through
// `viewer from space but not private`, so the model keeps private pages excluded with no race.
// The tenant switch is enforced at the route, and manage is required (uniform 403). The change is
// audited, sets noindex, and reindexes all published pages through the outbox. The doc builder
// recomputes is_public per page, so private pages need no filtering here.

const SPACE_PUBLIC_GRANT = (spaceId: string) => ({ user: 'user:*', relation: 'viewer', object: `space:${spaceId}` })

// Defence in depth before writing a user:* wildcard: the space must exist under this tenant's RLS.
// Fails with the same 403 as a non-manager so existence is not revealed.
async function assertSpaceInTenant(db: TenantDb, spaceId: string): Promise<void> {
  const [r] = await db.sql<{ id: string }[]>`SELECT id FROM spaces WHERE id = ${spaceId}`
  if (!r) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
}

// Enqueue a search upsert for every published page in the caller's transaction. Returns the jobs
// to fire after commit.
async function enqueueSpaceReindex(
  tx: Sql,
  args: { tenantId: string; spaceId: string },
): Promise<{ id: string; pageId: string }[]> {
  const pages = await tx<{ id: string }[]>`
    SELECT id FROM pages WHERE space_id = ${args.spaceId} AND published_at IS NOT NULL
  `
  const jobs: { id: string; pageId: string }[] = []
  for (const p of pages) {
    jobs.push({ id: await enqueueOutbox(tx, { tenantId: args.tenantId, pageId: p.id, operation: 'upsert' }), pageId: p.id })
  }
  return jobs
}

export async function setSpacePublic(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { spaceId: string; tenantId: string; userId: string; plan?: string },
): Promise<void> {
  await requireSpaceManage(fga, args.userId, args.spaceId)
  await assertSpaceInTenant(db, args.spaceId)
  const jobs = await db.tx(async (tx) => {
    if (args.plan !== undefined) {
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.userId}`, action: 'space.made_public', target: `space:${args.spaceId}` })
    }
    // A newly public space is not crawler-indexed by default.
    await tx`UPDATE spaces SET noindex = true WHERE id = ${args.spaceId}`
    const j = await enqueueSpaceReindex(tx, { tenantId: args.tenantId, spaceId: args.spaceId })
    await writeTuples(fga, [SPACE_PUBLIC_GRANT(args.spaceId)])
    return j
  })
  for (const j of jobs) processOutboxAsync(driver, j.id, { tenantId: args.tenantId, pageId: j.pageId, operation: 'upsert' })
  // Loaded at call time: pages.ts imports this module.
  const { rebakeListSnapshots } = await import('./pages.js')
  await rebakeListSnapshots(db, fga, { spaceId: args.spaceId })
  emit({ type: 'space.made_public', tenantId: args.tenantId, spaceId: args.spaceId, actorId: args.userId })
}

// Deletes the one tuple and reindexes. Per-page public grants and noindex are left as they are.
export async function unsetSpacePublic(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { spaceId: string; tenantId: string; userId: string; plan?: string },
): Promise<void> {
  await requireSpaceManage(fga, args.userId, args.spaceId)
  const jobs = await db.tx(async (tx) => {
    if (args.plan !== undefined) {
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, { actor: `user:${args.userId}`, action: 'space.made_non_public', target: `space:${args.spaceId}` })
    }
    const j = await enqueueSpaceReindex(tx, { tenantId: args.tenantId, spaceId: args.spaceId })
    // Tolerate only "already absent". Any other error must fail, since this tuple makes every
    // non-private published page public. Inside the transaction so a failure rolls back the audit row.
    await deleteTuples(fga, [SPACE_PUBLIC_GRANT(args.spaceId)])
      .catch((e) => { if (!isAlreadyConverged(e)) throw e })
    return j
  })
  for (const j of jobs) processOutboxAsync(driver, j.id, { tenantId: args.tenantId, pageId: j.pageId, operation: 'upsert' })
  emit({ type: 'space.made_non_public', tenantId: args.tenantId, spaceId: args.spaceId, actorId: args.userId })
}

// Manage-gated read of the space's public state for the toggle UI.
export async function isSpacePublic(fga: OpenFgaClient, args: { spaceId: string; userId: string }): Promise<boolean> {
  await requireSpaceManage(fga, args.userId, args.spaceId)
  // Read all pages: `viewer@user:*` may be past the first page.
  const tuples = await readObjectTuples(fga, `space:${args.spaceId}`)
  return tuples.some((k) => k.relation === 'viewer' && k.user === 'user:*')
}

// The tenant's public switch. Duplicates pages.ts publicSurfaceEnabled to avoid an import cycle.
async function spacePublicSurfaceEnabled(db: TenantDb): Promise<boolean> {
  const [row] = await db.sql<{ public_enabled: boolean }[]>`SELECT public_enabled FROM tenant_settings LIMIT 1`
  return row?.public_enabled === true
}

// ── Workspace-wide access ─────────────────────────────────────────────────
// "Everyone in the workspace" is the userset `tenant:<T>#member`, written on the member-only relations
// (viewer_member / commenter / editor_member, never `viewer` or `editor`, which also hold share links
// and user:*). Membership changes need no sync here, and share-link guests are never members.
// Three presets: view, comment, edit (edit + comment). Changing the preset converges to the new set.
export type WorkspaceAccessLevel = 'view' | 'comment' | 'edit'
export const WORKSPACE_ACCESS_LEVELS: readonly WorkspaceAccessLevel[] = ['view', 'comment', 'edit']
const WORKSPACE_ACCESS_RELATIONS: Record<WorkspaceAccessLevel, readonly string[]> = {
  view: ['viewer_member'],
  comment: ['commenter'],
  edit: ['editor_member', 'commenter'],
}
const WORKSPACE_RELATION_SET = new Set(Object.values(WORKSPACE_ACCESS_RELATIONS).flat())

// The tenant comes from the space's `tenant` tuple, never from the request. A missing or foreign
// tenant gets the same 403 as a non-manager.
async function spaceTenantFromFga(fga: OpenFgaClient, spaceId: string, callerTenantId: string): Promise<string> {
  // one relation on one object. A space has exactly one `tenant` tuple.
  const { tuples } = await fga.read({ relation: 'tenant', object: `space:${spaceId}` })
  const tenants = (tuples ?? []).map((t) => t.key?.user ?? '').filter((u) => u.startsWith('tenant:')).map((u) => u.slice('tenant:'.length))
  if (tenants.length !== 1 || tenants[0] !== callerTenantId) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  return tenants[0]
}

function levelOf(relations: ReadonlySet<string>): WorkspaceAccessLevel | null {
  if (relations.has('editor_member')) return 'edit'
  if (relations.has('commenter')) return 'comment'
  if (relations.has('viewer_member')) return 'view'
  return null
}

async function readWorkspaceRelations(fga: OpenFgaClient, spaceId: string, tenantId: string): Promise<Set<string>> {
  const principal = `tenant:${tenantId}#member`
  // one principal on one object is bounded by the type's relation count.
  const { tuples } = await fga.read({ user: principal, object: `space:${spaceId}` })
  return new Set((tuples ?? []).map((t) => t.key?.relation ?? '').filter((r) => WORKSPACE_RELATION_SET.has(r)))
}

/** The workspace-wide preset on this space, or null if it is not open to the workspace. */
export async function getSpaceWorkspaceAccess(
  db: TenantDb, fga: OpenFgaClient, args: { spaceId: string; tenantId: string; userId: string },
): Promise<{ level: WorkspaceAccessLevel | null; personal: boolean; memberCount: number }> {
  await requireSpaceManage(fga, args.userId, args.spaceId)
  const [row] = await db.sql<{ personal_owner_sub: string | null }[]>`SELECT personal_owner_sub FROM spaces WHERE id = ${args.spaceId}`
  if (!row) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  const tenantId = await spaceTenantFromFga(fga, args.spaceId, args.tenantId)
  // Active members of the caller's tenant, shown next to the setting. Only a count, manage-gated.
  const [count] = await db.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM members WHERE tenant_id = ${args.tenantId} AND deactivated_at IS NULL`
  return {
    level: levelOf(await readWorkspaceRelations(fga, args.spaceId, tenantId)),
    personal: row.personal_owner_sub !== null,
    memberCount: count?.n ?? 0,
  }
}

/**
 * Set or clear (`level: null`) workspace-wide access. Requires `manage`, so access managers cannot open
 * a space to everyone. Tuples change in the transaction that enqueues the reindex of published pages.
 * Until the reindex runs, the FGA check at display time filters results.
 */
export async function setSpaceWorkspaceAccess(
  db: TenantDb, fga: OpenFgaClient, driver: SearchDriver,
  args: { spaceId: string; tenantId: string; userId: string; level: WorkspaceAccessLevel | null; plan?: string },
): Promise<{ level: WorkspaceAccessLevel | null }> {
  await requireSpaceManage(fga, args.userId, args.spaceId)
  await assertSpaceInTenant(db, args.spaceId)
  if (args.level !== null && !WORKSPACE_ACCESS_LEVELS.includes(args.level)) {
    // Validated after the authority check so unauthorized callers learn nothing.
    throw Object.assign(new Error(`level must be one of: ${WORKSPACE_ACCESS_LEVELS.join(', ')}, or null`), { statusCode: 400, code: 'workspace_access_level' })
  }
  const [row] = await db.sql<{ personal_owner_sub: string | null }[]>`SELECT personal_owner_sub FROM spaces WHERE id = ${args.spaceId}`
  // A personal space cannot be opened to the workspace.
  if (row?.personal_owner_sub != null && args.level !== null) {
    throw Object.assign(new Error('a personal space cannot be opened to the workspace'), { statusCode: 409, code: 'personal_space_access_fixed' })
  }
  const tenantId = await spaceTenantFromFga(fga, args.spaceId, args.tenantId)
  const principal = `tenant:${tenantId}#member`
  const held = await readWorkspaceRelations(fga, args.spaceId, tenantId)
  const before = levelOf(held)
  const want = new Set(args.level ? WORKSPACE_ACCESS_RELATIONS[args.level] : [])
  const toWrite = [...want].filter((r) => !held.has(r)).map((relation) => ({ user: principal, relation, object: `space:${args.spaceId}` }))
  const toDelete = [...held].filter((r) => !want.has(r)).map((relation) => ({ user: principal, relation, object: `space:${args.spaceId}` }))
  if (toWrite.length === 0 && toDelete.length === 0) return { level: args.level }
  const jobs = await db.tx(async (tx) => {
    if (args.plan !== undefined) {
      // Uses the existing space.access_* audit actions.
      await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, {
        actor: `user:${args.userId}`, action: args.level === null ? 'space.access_revoked' : 'space.access_granted', target: `space:${args.spaceId}`,
      })
    }
    const j = await enqueueSpaceReindex(tx, { tenantId: args.tenantId, spaceId: args.spaceId })
    // Write before delete so changing presets never leaves a gap.
    if (toWrite.length) await writeTuples(fga, toWrite)
    if (toDelete.length) await deleteTuples(fga, toDelete)
    return j
  })
  for (const j of jobs) processOutboxAsync(driver, j.id, { tenantId: args.tenantId, pageId: j.pageId, operation: 'upsert' })
  if (args.level !== null) {
    emit({ type: 'space.access_granted', tenantId: args.tenantId, spaceId: args.spaceId, grantee: principal, relation: args.level, actorId: args.userId })
  } else if (before !== null) {
    emit({ type: 'space.access_revoked', tenantId: args.tenantId, spaceId: args.spaceId, grantee: principal, relation: before, actorId: args.userId })
  }
  return { level: args.level }
}

/** How many group names one response may carry. */
export const GROUP_NAMES_PAGE_LIMIT = 200

export interface GroupNamesPage { groups: string[]; nextCursor: string | null }

/**
 * The tenant's IdP group names (from members.groups), one page at a time. Also used by members.ts
 * for /admin/groups. The cursor is the name. DISTINCT makes it unique, so no tiebreaker is needed.
 */
export async function listGroupNames(
  db: TenantDb,
  args: { limit?: number; cursor?: string } = {},
): Promise<GroupNamesPage> {
  const limit = Math.min(1000, Math.max(1, args.limit ?? GROUP_NAMES_PAGE_LIMIT))
  const after = args.cursor ?? null
  const rows = await db.sql<{ g: string }[]>`
    SELECT g FROM (SELECT DISTINCT unnest(groups) AS g FROM members WHERE groups IS NOT NULL) names
     WHERE g IS NOT NULL AND g <> ''
       ${after != null ? db.sql`AND g > ${after}` : db.sql``}
     ORDER BY g
     LIMIT ${limit + 1}
  `
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const last = page[page.length - 1]
  return { groups: page.map((r) => r.g), nextCursor: hasMore && last ? last.g : null }
}

/** Every group name, walking all pages. */
export async function listAllGroupNames(db: TenantDb): Promise<string[]> {
  const out: string[] = []
  let cursor: string | undefined
  do {
    const page: GroupNamesPage = await listGroupNames(db, cursor ? { cursor } : {})
    out.push(...page.groups)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return out
}

export async function listTenantGroups(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { spaceId: string; userId: string; limit?: number; cursor?: string },
): Promise<GroupNamesPage> {
  // Group names can be sensitive, so only callers who can grant on this space may list them.
  await requireSpaceAccessAuthority(fga, args.userId, args.spaceId, { capabilities: [] })
  return listGroupNames(db, { ...(args.limit != null ? { limit: args.limit } : {}), ...(args.cursor != null ? { cursor: args.cursor } : {}) })
}

// Member typeahead for the grant picker. Returns {sub, displayName} only, so emails are not exposed.
export async function listMemberCandidates(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { spaceId: string; userId: string; q: string },
): Promise<{ sub: string; displayName: string | null }[]> {
  await requireSpaceAccessAuthority(fga, args.userId, args.spaceId, { capabilities: [] })
  return searchMemberCandidates(db, args.q)
}

// Candidate search shared by the space and page endpoints (their gates differ). At most 10 results,
// and an empty query returns [] so the first ten members are not listed.
export async function searchMemberCandidates(
  db: TenantDb,
  q: string,
): Promise<{ sub: string; displayName: string | null }[]> {
  const needle = q.trim()
  if (!needle) return []
  const like = `%${needle}%`
  const rows = await db.sql<{ sub: string; display_name: string | null }[]>`
    SELECT sub, display_name FROM members
    WHERE display_name ILIKE ${like} OR sub ILIKE ${like}
    ORDER BY display_name NULLS LAST, sub
    LIMIT 10
  `
  return rows.map((r) => ({ sub: r.sub, displayName: r.display_name }))
}

// ── Fastify plugin ────────────────────────────────────────────────────────

// Create the space home: a regular page titled with the space name, with `spaces.home_page_id` set
// in createPage's transaction (a lost race rolls back and returns 409). Requires space `edit`.
// The stored title is just the space name. "Home" is a translated UI label. updatePage refuses
// renaming the home page.

export async function createSpaceHome(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { tenantId: string; spaceId: string; userId: string },
): Promise<{ id: string }> {
  const canEdit = await check(fga, `user:${args.userId}`, 'edit', { type: 'space', id: args.spaceId })
  if (!canEdit) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
  const [row] = await db.sql<[{ name: string; home_page_id: string | null }?]>`
    SELECT name, home_page_id FROM spaces WHERE id = ${args.spaceId}`
  if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })
  // A trashed home is invisible, so allow replacing its pointer. If restored later, it comes back
  // as a regular page.
  let replaceable: string | null = null
  if (row.home_page_id) {
    const [cur] = await db.sql<[{ deleted_at: Date | null }?]>`SELECT deleted_at FROM pages WHERE id = ${row.home_page_id}`
    if (cur && cur.deleted_at == null) throw Object.assign(new Error('a home page already exists'), { statusCode: 409 })
    replaceable = row.home_page_id
  }
  const { createPage } = await import('./pages.js')
  const page = await createPage(db, fga, driver, {
    tenantId: args.tenantId,
    spaceId: args.spaceId,
    userId: args.userId,
    title: row.name,
    onCreatedInTx: async (tx, pageId) => {
      // The conditional update is the race guard: 0 rows means another request won, so roll back (409).
      const updated = replaceable
        ? await tx`UPDATE spaces SET home_page_id = ${pageId} WHERE id = ${args.spaceId} AND home_page_id = ${replaceable} RETURNING id`
        : await tx`UPDATE spaces SET home_page_id = ${pageId} WHERE id = ${args.spaceId} AND home_page_id IS NULL RETURNING id`
      if (updated.length === 0) throw Object.assign(new Error('a home page already exists'), { statusCode: 409 })
    },
  })
  return { id: page.id }
}

export async function spacesPlugin(app: FastifyInstance) {
  app.post<{ Body: { name: string } }>('/spaces', async (req, reply) => {
    const space = await createSpace(req.db, app.fga, {
      tenantId: req.tenant.id,
      userId: req.user.sub,
      name: req.body.name,
      plan: req.tenant.plan,
    })
    return reply.code(201).send(space)
  })

  // Paged `{ spaces, nextCursor }`, the same shape as `/members` and `/webhooks`.
  app.get<{ Querystring: { limit?: string; cursor?: string; q?: string; order?: string } }>('/spaces', async (req) => {
    // The keyset string is sealed again, so the token is opaque and another workspace's cursor is a 400.
    const page = await listSpaces(req.db, app.fga, req.user.sub, req.tenant.id, {
      limit: limitParam(req.query?.limit),
      cursor: openCursor(req.query?.cursor, req.tenant.id, 'spaces'),
      q: req.query?.q,
      order: req.query?.order === 'name' ? 'name' : 'created',
    })
    return { ...page, nextCursor: sealNext(page.nextCursor, req.tenant.id, 'spaces') }
  })

  // Batch id resolution (POST because the ids are in the body). See resolveSpaces.
  app.post<{ Body: { ids?: unknown } }>('/spaces/resolve', async (req, reply) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((x): x is string => typeof x === 'string') : null
    if (!ids || ids.length === 0 || ids.length > SPACES_RESOLVE_LIMIT) {
      return problemFromLegacy(reply, 400, 'ids must be a non-empty array of at most 100 space ids')
    }
    return { spaces: await resolveSpaces(req.db, app.fga, req.user.sub, ids) }
  })

  // Create-and-point the space home (edit-gated, with 409 when one exists).
  app.post<{ Params: { spaceId: string } }>('/spaces/:spaceId/home', async (req, reply) => {
    const created = await createSpaceHome(req.db, app.fga, app.searchDriver, {
      tenantId: req.tenant.id,
      spaceId: req.params.spaceId,
      userId: req.user.sub,
    })
    return reply.code(201).send(created)
  })

  // Tenant admin overview of all spaces (tenant#admin).
  app.get('/admin/spaces', async (req) => listAdminSpaces(req.db, app.fga, { tenantId: req.tenant.id, userId: req.user.sub }))
  app.get('/admin/public-spaces', async (req) => listAdminPublicSpaces(req.db, app.fga, { tenantId: req.tenant.id, userId: req.user.sub }))
  app.get('/admin/public-pages', async (req) => listAdminPublicPages(req.db, app.fga, { tenantId: req.tenant.id, userId: req.user.sub }))

  app.patch<{ Params: { spaceId: string }; Body: { name?: string } }>('/spaces/:spaceId', async (req) => {
    return updateSpace(req.db, app.fga, { spaceId: req.params.spaceId, userId: req.user.sub, name: req.body?.name ?? '', driver: app.searchDriver })
  })

  app.delete<{ Params: { spaceId: string } }>('/spaces/:spaceId', async (req, reply) => {
    await deleteSpace(req.db, app.fga, app.searchDriver, {
      tenantId: req.tenant.id,
      spaceId: req.params.spaceId,
      userId: req.user.sub,
    })
    return reply.code(204).send()
  })

  // Per-space page-creation policy (manage-gated). Only stored here, and createPage enforces it.
  app.get<{ Params: { spaceId: string } }>('/spaces/:spaceId/page-creation-policy', async (req) => {
    await requireSpaceManage(app.fga, req.user.sub, req.params.spaceId)
    const [row] = await req.db.sql<[{ page_creation_policy: string }?]>`
      SELECT page_creation_policy FROM spaces WHERE id = ${req.params.spaceId}`
    return { pageCreationPolicy: row?.page_creation_policy ?? 'editors' }
  })
  app.put<{ Params: { spaceId: string }; Body: { pageCreationPolicy?: string } }>('/spaces/:spaceId/page-creation-policy', async (req, reply) => {
    await requireSpaceManage(app.fga, req.user.sub, req.params.spaceId)
    const v = req.body?.pageCreationPolicy
    if (v !== 'editors' && v !== 'managers') return problemFromLegacy(reply, 400, "pageCreationPolicy ('editors' | 'managers') required")
    await req.db.sql`UPDATE spaces SET page_creation_policy = ${v} WHERE id = ${req.params.spaceId}`
    return { pageCreationPolicy: v }
  })

  // Per-space delete-mode override (manage-gated), where NULL inherits the tenant default. Enforced in
  // trashPage/permanentlyDeletePage. It controls how pages are deleted, never who may delete them.
  app.get<{ Params: { spaceId: string } }>('/spaces/:spaceId/delete-mode', async (req) => {
    await requireSpaceManage(app.fga, req.user.sub, req.params.spaceId)
    const [row] = await req.db.sql<[{ mode: string | null; tenant_mode: string | null }?]>`
      SELECT s.delete_mode AS mode, (SELECT delete_mode FROM tenant_settings LIMIT 1) AS tenant_mode
      FROM spaces s WHERE s.id = ${req.params.spaceId}`
    const tenantDefault = row?.tenant_mode ?? 'trash_only'
    return { deleteMode: row?.mode ?? null, tenantDefault, resolved: row?.mode ?? tenantDefault }
  })
  app.put<{ Params: { spaceId: string }; Body: { deleteMode?: string | null } }>('/spaces/:spaceId/delete-mode', async (req, reply) => {
    await requireSpaceManage(app.fga, req.user.sub, req.params.spaceId)
    const v = req.body?.deleteMode ?? null
    if (v !== null && v !== 'trash_only' && v !== 'both' && v !== 'direct_only') {
      return problemFromLegacy(reply, 400, "deleteMode ('trash_only' | 'both' | 'direct_only' | null) required")
    }
    await req.db.sql`UPDATE spaces SET delete_mode = ${v} WHERE id = ${req.params.spaceId}`
    return { deleteMode: v }
  })

  // ── per-space access (manageAccess) ──
  app.get<{ Params: { spaceId: string }; Querystring: { cursor?: string } }>('/spaces/:spaceId/access', async (req) => {
    const scope = `space-access:${req.params.spaceId}`
    const cursor = openCursor(req.query?.cursor, req.tenant.id, scope)
    const page = await listSpaceAccess(app.fga, req.db, {
      spaceId: req.params.spaceId, tenantId: req.tenant.id, userId: req.user.sub,
      ...(cursor ? { cursor } : {}),
    })
    return { ...page, nextCursor: sealNext(page.nextCursor, req.tenant.id, scope) }
  })
  // Workspace admins with inherited access (read-only rows in the roster).
  app.get<{ Params: { spaceId: string } }>('/spaces/:spaceId/workspace-admins', async (req) => ({
    admins: await listSpaceWorkspaceAdmins(app.fga, req.db, { spaceId: req.params.spaceId, tenantId: req.tenant.id, userId: req.user.sub }),
  }))

  // grantee = user:<sub> | group:<id>#member, or groupName, which the server resolves to the group id
  // the directory sync uses.
  app.post<{ Params: { spaceId: string }; Body: { grantee?: string; groupName?: string; relation?: string; relations?: string[]; replace?: boolean } }>('/spaces/:spaceId/access', async (req, reply) => {
    const grantee = req.body?.groupName ? groupGrantee(req.tenant.id, req.body.groupName) : (req.body?.grantee ?? '')
    // A user grantee must be a member of the caller's tenant. Groups pass.
    await assertGranteeIsMember(req.db, grantee)
    // `relations` (plural) grants a bundle such as editor = edit + comment, and `relation` grants one.
    if (Array.isArray(req.body?.relations) && req.body.relations.length > 0) {
      await grantSpaceAccessComposite(req.db, app.fga, app.searchDriver, {
        spaceId: req.params.spaceId, tenantId: req.tenant.id, userId: req.user.sub,
        grantee, capabilities: req.body.relations, plan: req.tenant.plan, replace: req.body?.replace === true,
        groupName: req.body?.groupName,
      })
      return reply.code(204).send()
    }
    await grantSpaceAccess(req.db, app.fga, app.searchDriver, {
      spaceId: req.params.spaceId, tenantId: req.tenant.id, userId: req.user.sub,
      grantee, capability: req.body?.relation ?? '', plan: req.tenant.plan, replace: req.body?.replace === true,
      groupName: req.body?.groupName,
    })
    return reply.code(204).send()
  })

  app.delete<{ Params: { spaceId: string }; Body: { grantee?: string; groupName?: string; relation?: string; relations?: string[] } }>('/spaces/:spaceId/access', async (req, reply) => {
    const grantee = req.body?.groupName ? groupGrantee(req.tenant.id, req.body.groupName) : (req.body?.grantee ?? '')
    try {
      // `relations` revokes a bundle in one transaction, and `relation` revokes one capability.
      const r = Array.isArray(req.body?.relations) && req.body.relations.length > 0
        ? await revokeSpaceAccessComposite(req.db, app.fga, app.searchDriver, {
            spaceId: req.params.spaceId, tenantId: req.tenant.id, userId: req.user.sub,
            grantee, capabilities: req.body.relations, plan: req.tenant.plan,
          })
        : await revokeSpaceAccess(req.db, app.fga, app.searchDriver, {
            spaceId: req.params.spaceId, tenantId: req.tenant.id, userId: req.user.sub,
            grantee, capability: req.body?.relation ?? '', plan: req.tenant.plan,
          })
      // 200 with the coverage payload (what still covers the capability after this removal).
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

  // Space public toggle (manage-gated). POST requires the tenant's public switch to be on (403
  // otherwise, even though the UI hides it). DELETE is always allowed.
  app.get<{ Params: { spaceId: string } }>('/spaces/:spaceId/public-access', async (req) => ({
    public: await isSpacePublic(app.fga, { spaceId: req.params.spaceId, userId: req.user.sub }),
  }))
  app.post<{ Params: { spaceId: string } }>('/spaces/:spaceId/public-access', async (req, reply) => {
    if (!(await spacePublicSurfaceEnabled(req.db))) throw Object.assign(new Error('public surface disabled for this tenant'), { statusCode: 403 })
    await setSpacePublic(req.db, app.fga, app.searchDriver, {
      spaceId: req.params.spaceId, tenantId: req.tenant.id, userId: req.user.sub, plan: req.tenant.plan,
    })
    return reply.code(204).send()
  })
  app.delete<{ Params: { spaceId: string } }>('/spaces/:spaceId/public-access', async (req, reply) => {
    await unsetSpacePublic(req.db, app.fga, app.searchDriver, {
      spaceId: req.params.spaceId, tenantId: req.tenant.id, userId: req.user.sub, plan: req.tenant.plan,
    })
    return reply.code(204).send()
  })

  // Workspace-wide access. PUT `{ level: 'view' | 'comment' | 'edit' | null }`.
  app.get<{ Params: { spaceId: string } }>('/spaces/:spaceId/workspace-access', async (req) => {
    return getSpaceWorkspaceAccess(req.db, app.fga, { spaceId: req.params.spaceId, tenantId: req.tenant.id, userId: req.user.sub })
  })
  app.put<{ Params: { spaceId: string }; Body: { level?: unknown } }>('/spaces/:spaceId/workspace-access', async (req) => {
    const raw = req.body?.level
    const level = raw === null ? null : (raw as WorkspaceAccessLevel)
    return setSpaceWorkspaceAccess(req.db, app.fga, app.searchDriver, {
      spaceId: req.params.spaceId, tenantId: req.tenant.id, userId: req.user.sub, level, plan: req.tenant.plan,
    })
  })

  app.get<{ Params: { spaceId: string } }>('/spaces/:spaceId/comment-open', async (req) => {
    return getSpaceCommentOpen(app.fga, { spaceId: req.params.spaceId, userId: req.user.sub })
  })
  app.patch<{ Params: { spaceId: string }; Body: { guests?: boolean; members?: boolean } }>('/spaces/:spaceId/comment-open', async (req) => {
    return setSpaceCommentOpen(app.fga, {
      spaceId: req.params.spaceId, userId: req.user.sub,
      guests: req.body?.guests, members: req.body?.members,
    })
  })

  // Group names for the grant picker (gated, since group names can be sensitive).
  app.get<{ Params: { spaceId: string }; Querystring: { limit?: string; cursor?: string } }>('/spaces/:spaceId/groups', async (req) => {
    const limit = Number.parseInt(req.query.limit ?? '', 10)
    const scope = `space-groups:${req.params.spaceId}`
    const cursor = openCursor(req.query.cursor, req.tenant.id, scope)
    const page = await listTenantGroups(req.db, app.fga, {
      spaceId: req.params.spaceId, userId: req.user.sub,
      ...(Number.isFinite(limit) ? { limit } : {}), ...(cursor ? { cursor } : {}),
    })
    return { ...page, nextCursor: sealNext(page.nextCursor, req.tenant.id, scope) }
  })

  app.get<{ Params: { spaceId: string }; Querystring: { q?: string } }>('/spaces/:spaceId/member-candidates', async (req) => {
    return listMemberCandidates(req.db, app.fga, { spaceId: req.params.spaceId, userId: req.user.sub, q: req.query?.q ?? '' })
  })

  app.patch<{ Params: { spaceId: string }; Body: { accentKey?: string | null } }>('/spaces/:spaceId/branding', async (req, reply) => {
    await updateSpaceBranding(req.db, app.fga, {
      spaceId: req.params.spaceId, tenantId: req.tenant.id, userId: req.user.sub,
      plan: req.tenant.plan, accentKey: req.body?.accentKey ?? null,
    })
    return reply.code(204).send()
  })

  app.post<{ Params: { spaceId: string }; Body: { data?: string } }>('/spaces/:spaceId/icon-image', { bodyLimit: ICON_BODY_LIMIT }, async (req, reply) => {
    await setSpaceIconImage(req.db, app.fga, app.storageDriver, {
      spaceId: req.params.spaceId, tenantId: req.tenant.id, userId: req.user.sub, dataBase64: req.body?.data ?? '',
    })
    return reply.code(204).send()
  })

  app.delete<{ Params: { spaceId: string } }>('/spaces/:spaceId/icon-image', async (req, reply) => {
    await clearSpaceIconImage(req.db, app.fga, {
      spaceId: req.params.spaceId, tenantId: req.tenant.id, userId: req.user.sub,
    })
    return reply.code(204).send()
  })

  // Import an export ZIP (base64) as pages under this space and return the import report. Members only
  // (no `config.guest`) and requires space `edit`. bodyLimit and streaming caps bound memory.
  // `publish` defaults to true so imported pages are readable and exportable right away.
  // `fileBase64` + `fileName` import a single Markdown, HTML or Word file instead. DOCX always goes to
  // the background job because conversion can take a while.
  app.post<{ Params: { spaceId: string }; Body: { zipBase64?: string; fileBase64?: string; fileName?: string | null; parentPageId?: string | null; publish?: boolean } }>(
    '/spaces/:spaceId/import', { bodyLimit: IMPORT_BODY_LIMIT }, async (req, reply) => {
      const archive = Buffer.from(req.body?.zipBase64 ?? req.body?.fileBase64 ?? '', 'base64')
      if (archive.length === 0) return problemFromLegacy(reply, 400, 'empty archive')
      const fileName = typeof req.body?.fileName === 'string' ? req.body.fileName : null
      try {
        const bytes = new Uint8Array(archive)
        // Check the space first so an invisible space returns 404 like the other import routes.
        await assertCanQueueImport(app.fga, req.db, req.user.sub, req.params.spaceId)
        if (sniffImportFile(bytes, fileName) === 'docx') {
          const importId = await enqueueImportJob({ storage: app.storageDriver }, bytes, {
            tenantId: req.tenant.id, spaceId: req.params.spaceId, userId: req.user.sub,
            parentPageId: req.body?.parentPageId ?? null, publish: resolveImportPublish(req.body?.publish),
            nodesTotal: 1, fileName,
          })
          return reply.code(202).send({ importId, status: 'queued', nodesTotal: 1 })
        }
        // Parse the archive first to decide whether it is small enough to import in this request.
        const prepared = await prepareAnyImport(bytes, fileName)
        if (prepared.nodeCount > IMPORT_SYNC_MAX_NODES) {
          // Large imports go to the background job. The space check above runs before this, so a
          // member without write access cannot store an archive.
          const importId = await enqueueImportJob({ storage: app.storageDriver }, new Uint8Array(archive), {
            tenantId: req.tenant.id, spaceId: req.params.spaceId, userId: req.user.sub,
            parentPageId: req.body?.parentPageId ?? null, publish: resolveImportPublish(req.body?.publish),
            nodesTotal: prepared.nodeCount, fileName,
          })
          return reply.code(202).send({ importId, status: 'queued', nodesTotal: prepared.nodeCount })
        }
        return await runPreparedImport(
          { db: req.db, fga: app.fga, storage: app.storageDriver, driver: app.searchDriver },
          prepared,
          {
            tenantId: req.tenant.id, spaceId: req.params.spaceId, userId: req.user.sub, plan: req.tenant.plan,
            parentPageId: req.body?.parentPageId ?? null, publish: resolveImportPublish(req.body?.publish),
          },
        )
      } catch (e) {
        if ((e as { statusCode?: number })?.statusCode === 404) return problem(reply, 404, 'not_found', 'not found')
        if ((e as { statusCode?: number })?.statusCode === 403) return problem(reply, 403, 'forbidden', 'forbidden')
        // The 409 includes the running import so the client can show its progress. `running` is null
        // if it finished in the meantime.
        if (e instanceof ImportBusyError) {
          return problemFromLegacy(reply, 409, 'an import is already running for this space', { running: e.running })
        }
        if (e instanceof ImportFileError) return importFileProblem(reply, e)
        if (e instanceof ImportTooLargeError) return problemFromLegacy(reply, 413, 'archive too large')
        if (e instanceof ImportInvalidError) return problemFromLegacy(reply, 400, 'invalid archive')
        throw e
      }
    })

  // Direct upload of the import archive (issue → PUT → confirm, like attachments), so proxy body-size
  // limits do not apply. Always processed by the background job, so proxy timeouts cannot cause a
  // retried duplicate. Members only, requires space `edit`, and issuance is rate-limited per member.
  app.post<{ Params: { spaceId: string }; Body: { sizeBytes?: number; fileName?: string | null; parentPageId?: string | null; publish?: boolean } }>(
    '/spaces/:spaceId/imports/uploads', async (req, reply) => {
      try {
        await assertCanQueueImport(app.fga, req.db, req.user.sub, req.params.spaceId)
        if (!(await bumpRateBucket(app.valkey, `rl:impup:${req.tenant.id}:${req.user.sub}`, importUploadIssueMax(), 3600))) {
          return tooManyRequests(reply, { code: 'rate_limited', retryAfterS: 3600, detail: 'too many uploads — try again later' })
        }
        const issued = await issueImportUpload({ storage: app.storageDriver }, {
          tenantId: req.tenant.id, spaceId: req.params.spaceId, userId: req.user.sub,
          sizeBytes: Number(req.body?.sizeBytes), parentPageId: req.body?.parentPageId ?? null, publish: resolveImportPublish(req.body?.publish),
          fileName: typeof req.body?.fileName === 'string' ? req.body.fileName : null,
        })
        return reply.code(201).send(issued)
      } catch (e) {
        if ((e as { statusCode?: number })?.statusCode === 404) return problem(reply, 404, 'not_found', 'not found')
        if ((e as { statusCode?: number })?.statusCode === 403) return problem(reply, 403, 'forbidden', 'forbidden')
        if (e instanceof ImportFileError) return importFileProblem(reply, e)
        if (e instanceof ImportTooLargeError) return problemFromLegacy(reply, 413, 'archive too large')
        if (e instanceof ImportInvalidError) return problemFromLegacy(reply, 400, 'invalid upload request')
        throw e
      }
    })

  app.post<{ Params: { spaceId: string; importId: string } }>('/spaces/:spaceId/imports/:importId/confirm', async (req, reply) => {
    try {
      // Checked again: permissions may have changed since issue, and confirm queues the work.
      await assertCanQueueImport(app.fga, req.db, req.user.sub, req.params.spaceId)
      const { importId } = await confirmImportUpload({ storage: app.storageDriver }, {
        tenantId: req.tenant.id, spaceId: req.params.spaceId, userId: req.user.sub, importId: req.params.importId,
      })
      return reply.code(202).send({ importId, status: 'queued' })
    } catch (e) {
      if ((e as { statusCode?: number })?.statusCode === 404) return problem(reply, 404, 'not_found', 'not found')
      if ((e as { statusCode?: number })?.statusCode === 403) return problem(reply, 403, 'forbidden', 'forbidden')
      if (e instanceof ImportUploadNotFoundError) return problem(reply, 404, 'not_found', 'not found')
      if (e instanceof ImportUploadMissingError) return problemFromLegacy(reply, 409, 'the archive has not been uploaded yet')
      if (e instanceof ImportBusyError) return problemFromLegacy(reply, 409, 'an import is already running for this space', { running: e.running })
      if (e instanceof ImportTooLargeError) return problemFromLegacy(reply, 413, 'archive too large')
      if (e instanceof ImportInvalidError) return problemFromLegacy(reply, 400, 'invalid upload')
      throw e
    }
  })

  // Progress and report of a queued import. Members only, requires space `edit`. Matched on
  // (id, tenant, space) because `imports` is a queue table without RLS.
  app.get<{ Params: { spaceId: string; importId: string } }>('/spaces/:spaceId/imports/:importId', async (req, reply) => {
    await assertCanQueueImport(app.fga, req.db, req.user.sub, req.params.spaceId)
    const row = await readImportStatus({ id: req.params.importId, tenantId: req.tenant.id, spaceId: req.params.spaceId, readerSub: req.user.sub })
    if (!row) return problem(reply, 404, 'not_found', 'not found')
    return row
  })

  // Public icon bytes, so <img> tags can load them without a bearer token. RLS scopes the query to
  // the Host's tenant, so another tenant's space id returns 404, as does an unset icon.
  app.get<{ Params: { spaceId: string } }>('/spaces/:spaceId/icon-image', { config: { public: true } }, async (req, reply) => {
    const [row] = await req.db.sql<{ icon_image_key: string | null; icon_image_content_type: string | null }[]>`
      SELECT icon_image_key, icon_image_content_type FROM space_settings WHERE space_id = ${req.params.spaceId}
    `
    if (!row?.icon_image_key) return reply.code(404).send()
    const bytes = await app.storageDriver.getObject(row.icon_image_key)
    return reply
      .header('Content-Type', row.icon_image_content_type ?? 'application/octet-stream')
      .header('Cache-Control', 'public, max-age=300')
      .send(Buffer.from(bytes))
  })
}
