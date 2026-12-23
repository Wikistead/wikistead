// Admin settings for the publish-time abuse filter and guest rate limits, plus the per-space layer.
// Banned words are matched by token set or substring (abuse-filter.ts), never compiled into a regex,
// so input cannot inject a pattern. Reads are admin-only: the word list is not shown to members.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { deprecatedAlias } from '../api-version.js'
import { requireTenantAdmin, check } from '@wikistead/authz'
import type { OpenFgaClient } from '@openfga/sdk'
import type { TenantDb } from '../db/index.js'
import { API_RATE_LIMIT_WINDOW_S } from '../rate-limit.js'

export interface AbuseFilterConfig {
  shrinkRatio: number | null   // (0,1] enables mass-delete detection, and null = off
  bannedWords: string[]        // trimmed, non-empty, case-insensitively de-duplicated, capped
}

// What the space itself set (NULL = inherit), as opposed to the effective policy.
export interface SpaceAbuseFilterConfig {
  shrinkRatio: number | null   // NULL = inherit the tenant floor
  bannedWords: string[] | null // NULL = inherit. A list is added to the tenant's words
}

const MAX_BANNED_WORDS = 500
const MAX_WORD_LEN = 100

// Same range the evaluator accepts, so a stored value never looks enabled while being ignored.
export function normalizeShrinkRatio(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1 ? v : null
}

// Case-insensitive de-duplication because the matcher lowercases.
export function normalizeBannedWords(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of v) {
    if (typeof raw !== 'string') continue
    const w = raw.trim().slice(0, MAX_WORD_LEN)
    if (!w) continue
    const key = w.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(w)
    if (out.length >= MAX_BANNED_WORDS) break
  }
  return out
}

export async function getAbuseFilterConfig(db: TenantDb): Promise<AbuseFilterConfig> {
  const [row] = await db.sql<{ abuse_shrink_ratio: number | null; abuse_banned_words: string[] | null }[]>`
    SELECT abuse_shrink_ratio, abuse_banned_words FROM tenant_settings LIMIT 1`
  return { shrinkRatio: row?.abuse_shrink_ratio ?? null, bannedWords: row?.abuse_banned_words ?? [] }
}

// Effective policy = tenant settings plus the space layer. A space can only make it stricter: banned
// words are unioned and the higher shrink ratio wins.
export function resolveEffectiveAbusePolicy(tenant: AbuseFilterConfig, space: SpaceAbuseFilterConfig): AbuseFilterConfig {
  const shrink = Math.max(tenant.shrinkRatio ?? 0, space.shrinkRatio ?? 0)
  const banned = new Set<string>()
  for (const w of tenant.bannedWords) banned.add(w)
  for (const w of space.bannedWords ?? []) banned.add(w)
  return { shrinkRatio: shrink > 0 ? shrink : null, bannedWords: [...banned] }
}

export async function getSpaceAbuseFilterConfig(db: TenantDb, spaceId: string): Promise<SpaceAbuseFilterConfig> {
  const [row] = await db.sql<{ abuse_shrink_ratio: number | null; abuse_banned_words: string[] | null }[]>`
    SELECT abuse_shrink_ratio, abuse_banned_words FROM space_settings WHERE space_id = ${spaceId}`
  return { shrinkRatio: row?.abuse_shrink_ratio ?? null, bannedWords: row?.abuse_banned_words ?? null }
}

export async function getEffectiveAbusePolicyForSpace(db: TenantDb, spaceId: string): Promise<AbuseFilterConfig> {
  const [tenant, space] = await Promise.all([getAbuseFilterConfig(db), getSpaceAbuseFilterConfig(db, spaceId)])
  return resolveEffectiveAbusePolicy(tenant, space)
}

// Admin only, and requireTenantAdmin throws 403 before any write.
export async function updateAbuseFilterConfig(
  db: TenantDb,
  fga: import('@openfga/sdk').OpenFgaClient,
  args: { tenantId: string; userId: string; shrinkRatio: unknown; bannedWords: unknown },
): Promise<AbuseFilterConfig> {
  await requireTenantAdmin(fga, args.userId, args.tenantId)
  const shrinkRatio = normalizeShrinkRatio(args.shrinkRatio)
  const bannedWords = normalizeBannedWords(args.bannedWords)
  // Upsert: a new tenant has no tenant_settings row, and a bare UPDATE would change nothing.
  await db.sql`
    INSERT INTO tenant_settings (tenant_id, abuse_shrink_ratio, abuse_banned_words, updated_at)
    VALUES (${args.tenantId}, ${shrinkRatio}, ${bannedWords}, now())
    ON CONFLICT (tenant_id) DO UPDATE SET abuse_shrink_ratio = ${shrinkRatio}, abuse_banned_words = ${bannedWords}, updated_at = now()
  `
  return { shrinkRatio, bannedWords }
}

// Gated on `moderate` (weaker than `manage`): moderators run the patrol queue these settings drive.
// `moderate` includes managers in the FGA model.
export async function requireSpaceModerate(fga: OpenFgaClient, userId: string, spaceId: string): Promise<void> {
  const canModerate = await check(fga, `user:${userId}`, 'moderate', { type: 'space', id: spaceId })
  if (!canModerate) throw Object.assign(new Error('forbidden'), { statusCode: 403 })
}

export async function updateSpaceAbuseFilterConfig(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; spaceId: string; userId: string; shrinkRatio: unknown; bannedWords: unknown },
): Promise<SpaceAbuseFilterConfig> {
  await requireSpaceModerate(fga, args.userId, args.spaceId)
  // null means inherit.
  const shrinkRatio = args.shrinkRatio == null ? null : normalizeShrinkRatio(args.shrinkRatio)
  const bannedWords = args.bannedWords == null ? null : normalizeBannedWords(args.bannedWords)
  // space_settings rows are created lazily.
  await db.sql`
    INSERT INTO space_settings (space_id, tenant_id, abuse_shrink_ratio, abuse_banned_words, updated_at)
    VALUES (${args.spaceId}, ${args.tenantId}, ${shrinkRatio}, ${bannedWords}, now())
    ON CONFLICT (space_id) DO UPDATE SET abuse_shrink_ratio = ${shrinkRatio}, abuse_banned_words = ${bannedWords}, updated_at = now()`
  return { shrinkRatio, bannedWords }
}

// Guest caps enforced by the server and collab, each per share link and per anonymous session, counted
// over the fixed window API_RATE_LIMIT_WINDOW_S. apps/collab reads the same columns. `attachMaxBytes` is
// a size limit checked against the stored object at confirm time.
export const GUEST_LIMIT_COLUMNS = {
  publishPerLink: 'abuse_publish_rate_link_max',
  publishPerSession: 'abuse_publish_rate_session_max',
  searchPerLink: 'abuse_search_rate_link_max',
  searchPerSession: 'abuse_search_rate_session_max',
  createPagePerLink: 'abuse_create_page_link_max',
  createPagePerSession: 'abuse_create_page_session_max',
  attachPerLink: 'abuse_attach_count_link_max',
  attachPerSession: 'abuse_attach_count_session_max',
  connectPerLink: 'abuse_connect_rate_link_max',
  connectPerSession: 'abuse_connect_rate_session_max',
  attachMaxBytes: 'abuse_attach_guest_max_bytes',
} as const
export type GuestLimitKey = keyof typeof GUEST_LIMIT_COLUMNS
export type GuestLimits = Record<GuestLimitKey, number | null>
const GUEST_LIMIT_KEYS = Object.keys(GUEST_LIMIT_COLUMNS) as GuestLimitKey[]
const GUEST_LIMIT_COLUMN_LIST = GUEST_LIMIT_KEYS.map((k) => GUEST_LIMIT_COLUMNS[k])
// The count columns are INTEGER. Anything above this is an "effectively unlimited" typo.
export const MAX_GUEST_LIMIT = 1_000_000
// The size column is BIGINT. 100 GiB is far beyond any object store's single-upload size.
export const MAX_GUEST_ATTACH_BYTES = 100 * 1024 ** 3

// Returns null for anything that is not a positive integer within the ceiling. Writes reject such
// values instead of storing them as unlimited, so a typo cannot disable a protection.
export function normalizeGuestLimit(v: unknown, max = MAX_GUEST_LIMIT): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= max ? v : null
}
const limitMax = (k: GuestLimitKey) => (k === 'attachMaxBytes' ? MAX_GUEST_ATTACH_BYTES : MAX_GUEST_LIMIT)
const invalidGuestLimit = (field: string) =>
  Object.assign(new Error(`invalid guest limit: ${field}`), { statusCode: 400, code: 'invalid_guest_limit' })

export async function getGuestLimits(db: TenantDb): Promise<GuestLimits> {
  const [row] = await db.sql<Record<string, number | string | null>[]>`
    SELECT ${db.sql(GUEST_LIMIT_COLUMN_LIST)} FROM tenant_settings LIMIT 1`
  const out = {} as GuestLimits
  // BIGINT comes back from the driver as a string, and every cap is returned as a number.
  for (const k of GUEST_LIMIT_KEYS) {
    const v = row?.[GUEST_LIMIT_COLUMNS[k]]
    out[k] = v == null ? null : Number(v)
  }
  return out
}

// Admin only. Absent keys are kept, null clears a cap. Any invalid value rejects the whole PATCH
// before anything is written.
export async function updateGuestLimits(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; userId: string; body: unknown },
): Promise<GuestLimits> {
  await requireTenantAdmin(fga, args.userId, args.tenantId)
  if (args.body == null || typeof args.body !== 'object' || Array.isArray(args.body)) throw invalidGuestLimit('body')
  const body = args.body as Record<string, unknown>
  const changes: Partial<GuestLimits> = {}
  for (const k of GUEST_LIMIT_KEYS) {
    if (!(k in body)) continue
    const v = body[k]
    if (v === null) { changes[k] = null; continue }
    const n = normalizeGuestLimit(v, limitMax(k))
    if (n === null) throw invalidGuestLimit(k)
    changes[k] = n
  }
  const next = { ...(await getGuestLimits(db)), ...changes }
  const row: Record<string, string | number | null> = {}
  for (const k of GUEST_LIMIT_KEYS) row[GUEST_LIMIT_COLUMNS[k]] = next[k]
  const cols: string[] = [...GUEST_LIMIT_COLUMN_LIST]
  const insertRow: Record<string, string | number | null> = { tenant_id: args.tenantId, ...row }
  // Upsert: a freshly provisioned tenant has no tenant_settings row.
  await db.sql`
    INSERT INTO tenant_settings ${db.sql(insertRow, ['tenant_id', ...cols])}
    ON CONFLICT (tenant_id) DO UPDATE SET ${db.sql(row, cols)}, updated_at = now()`
  return next
}

// How many candidate links the presence check confirms against OpenFGA before giving up.
const EDIT_LINK_PROBE_LIMIT = 50

// Whether anonymous editing can reach this space: an edit share link that OpenFGA still grants `edit`
// through, checked as the collab server checks guests (with current_time for expiry). The SQL only
// narrows candidates. Returns null if the probe limit was hit without a match. Used for display only.
export async function spaceHasEditShareLink(db: TenantDb, fga: OpenFgaClient, spaceId: string): Promise<boolean | null> {
  const rows = await db.sql<{ id: string; resource_type: 'space' | 'page'; resource_id: string }[]>`
    SELECT sl.id, sl.resource_type, sl.resource_id
    FROM share_links sl
    LEFT JOIN pages p ON sl.resource_type = 'page' AND p.id::text = sl.resource_id::text
    WHERE sl.capability = 'edit' AND sl.revoked_at IS NULL
      AND (sl.expires_at IS NULL OR sl.expires_at > now())
      AND (
        (sl.resource_type = 'space' AND sl.resource_id = ${spaceId})
        OR (sl.resource_type = 'page' AND p.space_id = ${spaceId} AND p.deleted_at IS NULL)
      )
    ORDER BY (sl.resource_type = 'space') DESC, sl.created_at DESC
    LIMIT ${EDIT_LINK_PROBE_LIMIT + 1}`
  const now = new Date().toISOString()
  for (const r of rows.slice(0, EDIT_LINK_PROBE_LIMIT)) {
    if (await check(fga, `share_link:${r.id}`, 'edit', { type: r.resource_type, id: r.resource_id }, { current_time: now })) return true
  }
  return rows.length > EDIT_LINK_PROBE_LIMIT ? null : false
}

export async function abuseConfigPlugin(app: FastifyInstance) {
  const getFilter = async (req: FastifyRequest) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    return getAbuseFilterConfig(req.db)
  }
  // JSON Merge Patch: an absent member keeps the stored value, `null` clears it.
  type FilterBody = { Body: { shrinkRatio?: unknown; bannedWords?: unknown } }
  type LimitsBody = { Body: Record<string, unknown> }
  const patchFilter = async (req: FastifyRequest<FilterBody>) => {
    const body = req.body ?? {}
    const current = 'shrinkRatio' in body && 'bannedWords' in body ? null : await getAbuseFilterConfig(req.db)
    return updateAbuseFilterConfig(req.db, app.fga, {
      tenantId: req.tenant.id, userId: req.user.sub,
      shrinkRatio: 'shrinkRatio' in body ? (body.shrinkRatio ?? null) : current?.shrinkRatio ?? null,
      bannedWords: 'bannedWords' in body ? (body.bannedWords ?? []) : current?.bannedWords ?? [],
    })
  }
  // `windowSeconds` lets the UI show the window the caps are counted over.
  const getLimits = async (req: FastifyRequest) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    return { limits: await getGuestLimits(req.db), windowSeconds: API_RATE_LIMIT_WINDOW_S }
  }
  const patchLimits = async (req: FastifyRequest<LimitsBody>) => {
    const limits = await updateGuestLimits(req.db, app.fga, { tenantId: req.tenant.id, userId: req.user.sub, body: req.body })
    return { limits, windowSeconds: API_RATE_LIMIT_WINDOW_S }
  }
  // Admin-only writes live under /admin/*. The /tenant/* spellings are deprecated aliases.
  app.get('/admin/abuse-filter', getFilter)
  app.patch<FilterBody>('/admin/abuse-filter', patchFilter)
  app.get('/admin/guest-limits', getLimits)
  app.patch<LimitsBody>('/admin/guest-limits', patchLimits)
  app.get('/tenant/abuse-filter', { preHandler: deprecatedAlias('/admin/abuse-filter') }, getFilter)
  app.patch<FilterBody>('/tenant/abuse-filter', { preHandler: deprecatedAlias('/admin/abuse-filter') }, patchFilter)
  app.get('/tenant/guest-limits', { preHandler: deprecatedAlias('/admin/guest-limits') }, getLimits)
  app.patch<LimitsBody>('/tenant/guest-limits', { preHandler: deprecatedAlias('/admin/guest-limits') }, patchLimits)

  // Returns the space's own layer and the effective policy.
  app.get<{ Params: { spaceId: string } }>('/spaces/:spaceId/abuse-filter', async (req) => {
    await requireSpaceModerate(app.fga, req.user.sub, req.params.spaceId)
    const [space, tenant, effective, hasEditShareLink] = await Promise.all([
      getSpaceAbuseFilterConfig(req.db, req.params.spaceId),
      getAbuseFilterConfig(req.db),
      getEffectiveAbusePolicyForSpace(req.db, req.params.spaceId),
      spaceHasEditShareLink(req.db, app.fga, req.params.spaceId),
    ])
    return { space, tenantFloor: tenant, effective, hasEditShareLink }
  })
  app.patch<{ Params: { spaceId: string }; Body: { shrinkRatio?: unknown; bannedWords?: unknown } }>('/spaces/:spaceId/abuse-filter', async (req) => {
    return updateSpaceAbuseFilterConfig(req.db, app.fga, {
      tenantId: req.tenant.id, spaceId: req.params.spaceId, userId: req.user.sub,
      // A missing field means inherit (null).
      shrinkRatio: 'shrinkRatio' in (req.body ?? {}) ? req.body!.shrinkRatio : null,
      bannedWords: 'bannedWords' in (req.body ?? {}) ? req.body!.bannedWords : null,
    })
  })
}
