import type { Space } from "../data/queries";

// Bounded space-switcher logic, free of React/cmdk imports so it can be unit tested.

const RECENT_KEY = "wks:recent-spaces";
const DEFAULT_LIMIT = 8;

export function readRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

// Record a device-local "recently used" space (most recent first, deduped).
export function recordRecentSpace(id: string): void {
  try {
    const next = [id, ...readRecent().filter((x) => x !== id)].slice(0, 20);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    /* localStorage unavailable, and recents are best-effort */
  }
}

// The bounded default set (empty query) or the filtered set over all viewable spaces. Pinned spaces
// come first in pin order and are never capped. Then come the current space, recents, and the rest up to
// the cap. `pinnedIds` is the member's server-side pin order.
export function visibleSpaces(spaces: Space[], currentId: string | undefined, query: string, pinnedIds: string[] = []): Space[] {
  const q = query.trim().toLowerCase();
  if (q) return spaces.filter((s) => (s.name || "").toLowerCase().includes(q));
  const byId = new Map(spaces.map((s) => [s.id, s]));
  const out: Space[] = [];
  for (const id of pinnedIds) {
    const s = byId.get(id);
    if (s && !out.includes(s)) out.push(s);
  }
  const cur = currentId ? byId.get(currentId) : undefined;
  if (cur && !out.includes(cur)) out.push(cur);
  // The cap applies only to the non-pinned tail, so pins never crowd out current/recents.
  const cap = DEFAULT_LIMIT + pinnedIds.filter((id) => byId.has(id)).length;
  for (const id of readRecent()) {
    if (out.length >= cap) return out;
    if (id === currentId) continue;
    const s = byId.get(id);
    if (s && !out.includes(s)) out.push(s);
  }
  for (const s of spaces) {
    if (out.length >= cap) break;
    if (out.includes(s)) continue;
    out.push(s);
  }
  return out;
}

// No hidden-space count or client-side name sort: the client holds only the first roster page, and
// name order comes from the server's keyset walk (useSpacesByName).
