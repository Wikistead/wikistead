// Guest publish rate caps: fixed-window buckets (bumpRateBucket) per share link and per pseudonymous
// guest session, never per IP. The session cap limits one guest without using up the link's budget
// (set it below the link cap). Members are not capped here. NULL means unlimited, and the Infinity
// short-circuit skips Valkey, so self-host pays almost nothing.
import type IORedis from 'ioredis'
import type { TenantDb } from './db/index.js'
import { bumpRateBucket, API_RATE_LIMIT_WINDOW_S } from './rate-limit.js'

export interface GuestRateIdentity {
  tenantId: string
  shareLinkId: string
  // Missing on older tokens without a pseudonymous id, in which case only the link bucket applies.
  anonId?: string
}

// NULL or ≤0 means unlimited (a 0 cap would block every publish), like the shrink-ratio guard in
// abuse-filter.ts.
export function normalizeRateMax(max: number | null | undefined): number {
  return max != null && max > 0 ? max : Infinity
}

// True when within budget. Bumps the link bucket and, if present, the session bucket. Rejected
// attempts also count.
async function twoBucketAllowed(
  valkey: IORedis,
  id: GuestRateIdentity,
  surface: string,
  linkMaxRaw: number | null | undefined,
  sessionMaxRaw: number | null | undefined,
): Promise<boolean> {
  const linkMax = normalizeRateMax(linkMaxRaw)
  const sessionMax = normalizeRateMax(sessionMaxRaw)
  const okLink = await bumpRateBucket(valkey, `rl:abuse:${surface}:link:${id.tenantId}:${id.shareLinkId}`, linkMax, API_RATE_LIMIT_WINDOW_S)
  const okSession = id.anonId
    ? await bumpRateBucket(valkey, `rl:abuse:${surface}:anon:${id.tenantId}:${id.anonId}`, sessionMax, API_RATE_LIMIT_WINDOW_S)
    : true
  return okLink && okSession
}

export async function guestPublishRateAllowed(valkey: IORedis, db: TenantDb, id: GuestRateIdentity): Promise<boolean> {
  const [caps] = await db.sql<[{ abuse_publish_rate_link_max: number | null; abuse_publish_rate_session_max: number | null }?]>`
    SELECT abuse_publish_rate_link_max, abuse_publish_rate_session_max FROM tenant_settings WHERE tenant_id = ${id.tenantId}
  `
  return twoBucketAllowed(valkey, id, 'pub', caps?.abuse_publish_rate_link_max, caps?.abuse_publish_rate_session_max)
}

// Guest page-creation cap, checked at the create-publish endpoint. Same two buckets as publish.
export async function guestCreatePageRateAllowed(valkey: IORedis, db: TenantDb, id: GuestRateIdentity): Promise<boolean> {
  const [caps] = await db.sql<[{ abuse_create_page_link_max: number | null; abuse_create_page_session_max: number | null }?]>`
    SELECT abuse_create_page_link_max, abuse_create_page_session_max FROM tenant_settings WHERE tenant_id = ${id.tenantId}
  `
  return twoBucketAllowed(valkey, id, 'create', caps?.abuse_create_page_link_max, caps?.abuse_create_page_session_max)
}

// Guest attachment count cap per window (API_RATE_LIMIT_WINDOW_S). It is not a lifetime total. Bumped at
// presign, so abandoned uploads still count.
export async function guestAttachRateAllowed(valkey: IORedis, db: TenantDb, id: GuestRateIdentity): Promise<boolean> {
  const [caps] = await db.sql<[{ abuse_attach_count_link_max: number | null; abuse_attach_count_session_max: number | null }?]>`
    SELECT abuse_attach_count_link_max, abuse_attach_count_session_max FROM tenant_settings WHERE tenant_id = ${id.tenantId}
  `
  return twoBucketAllowed(valkey, id, 'attach', caps?.abuse_attach_count_link_max, caps?.abuse_attach_count_session_max)
}

// Guest per-file size cap, checked at confirm against the HeadObject size (never the client's).
// NULL or ≤0 means unlimited.
export async function guestAttachMaxBytes(db: TenantDb, tenantId: string): Promise<number> {
  const [caps] = await db.sql<[{ abuse_attach_guest_max_bytes: string | number | null }?]>`
    SELECT abuse_attach_guest_max_bytes FROM tenant_settings WHERE tenant_id = ${tenantId}
  `
  return normalizeRateMax(caps?.abuse_attach_guest_max_bytes == null ? null : Number(caps.abuse_attach_guest_max_bytes))
}

// Guest search cap, with the same two buckets, so a public share link cannot flood Meilisearch and FGA.
// NULL means unlimited. Members are not capped here.
export async function guestSearchRateAllowed(valkey: IORedis, db: TenantDb, id: GuestRateIdentity): Promise<boolean> {
  const [caps] = await db.sql<[{ abuse_search_rate_link_max: number | null; abuse_search_rate_session_max: number | null }?]>`
    SELECT abuse_search_rate_link_max, abuse_search_rate_session_max FROM tenant_settings WHERE tenant_id = ${id.tenantId}
  `
  return twoBucketAllowed(valkey, id, 'search', caps?.abuse_search_rate_link_max, caps?.abuse_search_rate_session_max)
}
