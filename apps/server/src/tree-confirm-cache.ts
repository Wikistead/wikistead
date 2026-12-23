// A short-lived, per-viewer cache of the page tree's view checks, following the same rules as the
// title-dictionary cache. A page open can need a few hundred FGA checks, and repeated opens of the same
// space within seconds should not repeat them.
//
//   - Keyed by tenant, viewer and space, so nothing is shared across principals.
//   - Entries expire on TTL and are dropped on the same tenant invalidation as the title-dictionary cache
//     (permission changes go through reindex). Writes started before an invalidation are refused.
//   - Page ids missing from an entry are checked against FGA, never assumed.
//   - Guests and checks that carry context bypass the cache: share-link revokes do not go through the
//     reindex outbox, and the key has no current_time for expiring conditions.
//
// The invalidation fires only after a successful reindex and the map is per process, so the TTL is the
// fallback. The generation guard reuses titleDictGeneration, so every invalidation must clear both caches.
import { titleDictGeneration } from './title-dict-cache.js'

interface Entry { verdicts: Map<string, boolean>; expires: number }

const TTL_MS = 5_000
const MAX_ENTRIES = 500

const cache = new Map<string, Entry>()

const keyFor = (tenantId: string, subject: string, spaceId: string): string => `${tenantId} ${subject} ${spaceId}`

export function getTreeConfirm(tenantId: string, subject: string, spaceId: string, now = Date.now()): Map<string, boolean> | undefined {
  const hit = cache.get(keyFor(tenantId, subject, spaceId))
  if (!hit) return undefined
  if (hit.expires <= now) { cache.delete(keyFor(tenantId, subject, spaceId)); return undefined }
  return hit.verdicts
}

export function setTreeConfirm(
  tenantId: string,
  subject: string,
  spaceId: string,
  verdicts: Map<string, boolean>,
  now = Date.now(),
  // The titleDictGeneration read before computing. A mismatch means it was invalidated: do not store.
  seenGeneration?: number,
): void {
  if (seenGeneration !== undefined && seenGeneration !== titleDictGeneration(tenantId)) return
  if (cache.size >= MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(keyFor(tenantId, subject, spaceId), { verdicts, expires: now + TTL_MS })
}

// Lock/freeze badges, one fga.read per page. Display only, never an access decision, so a few seconds of
// staleness is acceptable. Same TTL and invalidation.
interface BadgeEntry { value: { private: boolean; frozen: 'full' | 'guests' | null }; expires: number }
const badgeCache = new Map<string, BadgeEntry>()

export function getCachedBadge(tenantId: string, pageId: string, now = Date.now()): BadgeEntry['value'] | undefined {
  const hit = badgeCache.get(`${tenantId} ${pageId}`)
  if (!hit) return undefined
  if (hit.expires <= now) { badgeCache.delete(`${tenantId} ${pageId}`); return undefined }
  return hit.value
}

export function setCachedBadge(tenantId: string, pageId: string, value: BadgeEntry['value'], now = Date.now()): void {
  if (badgeCache.size >= 5000) {
    const oldest = badgeCache.keys().next().value
    if (oldest !== undefined) badgeCache.delete(oldest)
  }
  badgeCache.set(`${tenantId} ${pageId}`, { value, expires: now + TTL_MS })
}

// Called by the freeze/private writes so the tree updates immediately.
export function invalidatePageBadge(tenantId: string, pageId: string): void {
  badgeCache.delete(`${tenantId} ${pageId}`)
}

// Called next to invalidateTitleDictCache in app.ts.
// Tests only: clear everything, since suites share tenants.
export function clearTreeConfirmCacheForTests(): void {
  cache.clear()
  badgeCache.clear()
}

export function invalidateTreeConfirmCache(tenantId: string): void {
  for (const k of cache.keys()) if (k.startsWith(`${tenantId} `)) cache.delete(k)
  for (const k of badgeCache.keys()) if (k.startsWith(`${tenantId} `)) badgeCache.delete(k)
}
