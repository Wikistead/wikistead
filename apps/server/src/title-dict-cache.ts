// A short-lived, per-viewer cache for the title dictionary.
//
// Confirming the dictionary against OpenFGA can take over a second, so results are cached briefly.
//
//   - Keyed by tenant and viewer: a dictionary is the titles one principal may see.
//   - Entries expire after a few seconds and are dropped for the whole tenant when its dictionary
//     invalidation fires (the same outbox signal that tells clients).
//   - Each tenant has a generation that invalidation bumps. A result computed under an older generation
//     is not stored, so a revoke during computation cannot be overwritten by a stale result.
//   - A miss is never answered from a stale entry.
//
// In-process only. An instance that missed an invalidation still expires entries on TTL.
export interface TitleDictValue { entries: { id: string; title: string }[]; capped: boolean }

interface Entry { value: TitleDictValue; expires: number }

const TTL_MS = 5_000;
const MAX_ENTRIES = 500; // one per active viewer, oldest evicted first

const cache = new Map<string, Entry>();
// Bumped by every invalidation. A writer may only store if the value still matches the one it read.
const generation = new Map<string, number>();

export function titleDictGeneration(tenantId: string): number {
  return generation.get(tenantId) ?? 0;
}

const keyFor = (tenantId: string, subject: string): string => `${tenantId}\x00${subject}`;

export function getCachedTitleDict(tenantId: string, subject: string, now = Date.now()): TitleDictValue | undefined {
  const hit = cache.get(keyFor(tenantId, subject));
  if (!hit) return undefined;
  if (hit.expires <= now) { cache.delete(keyFor(tenantId, subject)); return undefined; }
  return hit.value;
}

export function setCachedTitleDict(
  tenantId: string,
  subject: string,
  value: TitleDictValue,
  now = Date.now(),
  // The generation read before computing. Omit only for synchronously computed values (tests).
  seenGeneration?: number,
): void {
  // Invalidated during computation: do not store. The caller may still return it to the current request.
  if (seenGeneration !== undefined && seenGeneration !== titleDictGeneration(tenantId)) return;
  if (cache.size >= MAX_ENTRIES) {
    // Map preserves insertion order, so the first key is the oldest write.
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(keyFor(tenantId, subject), { value, expires: now + TTL_MS });
}

// Drops every viewer's dictionary for this tenant. Called where the client invalidation is published.
export function invalidateTitleDictCache(tenantId: string): void {
  generation.set(tenantId, titleDictGeneration(tenantId) + 1);
  const prefix = `${tenantId}\x00`;
  for (const k of [...cache.keys()]) if (k.startsWith(prefix)) cache.delete(k);
}

// On a miss the route answers empty at once and a background fill computes, stores and tells clients to
// refetch. One fill per (tenant, subject) at a time, so concurrent page opens share one computation.
const inflight = new Set<string>();
export function beginTitleDictFill(tenantId: string, subject: string): boolean {
  const k = keyFor(tenantId, subject);
  if (inflight.has(k)) return false;
  inflight.add(k);
  return true;
}
export function endTitleDictFill(tenantId: string, subject: string): void {
  inflight.delete(keyFor(tenantId, subject));
}

export function clearTitleDictCache(): void { cache.clear(); generation.clear(); inflight.clear(); }
