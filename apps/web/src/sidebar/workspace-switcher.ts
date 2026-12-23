// Pure parts of the workspace switcher: parsing the server's list, ordering (most recently used in this
// browser, then by name), and validating server-built URLs before the browser follows or loads them.

export interface WorkspaceEntry {
  slug: string;
  name: string | null;
  kind: "member" | "guest";
  removalPending: boolean;
  current: boolean;
  switchUrl: string;
  logoUrl: string | null;
}

export const RECENT_WORKSPACES_KEY = "wks.workspaceSwitcher.recent";
const RECENT_MAX = 50;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

type Recent = Record<string, number>;

export function readRecentWorkspaces(storage: Pick<Storage, "getItem"> | null = safeStorage()): Recent {
  try {
    const raw = storage?.getItem(RECENT_WORKSPACES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Recent = {};
    for (const [k, v] of Object.entries(parsed)) if (SLUG.test(k) && typeof v === "number" && Number.isFinite(v)) out[k] = v;
    return out;
  } catch {
    return {};
  }
}

/** Stamp a workspace as opened now. Keeps the newest RECENT_MAX entries and never throws (no storage, quota, private mode). */
export function recordWorkspaceVisit(slug: string, now = Date.now(), storage: Pick<Storage, "getItem" | "setItem"> | null = safeStorage()): void {
  if (!SLUG.test(slug) || !storage) return;
  const recent = { ...readRecentWorkspaces(storage), [slug]: now };
  const kept = Object.entries(recent).sort((a, b) => b[1] - a[1]).slice(0, RECENT_MAX);
  try { storage.setItem(RECENT_WORKSPACES_KEY, JSON.stringify(Object.fromEntries(kept))); } catch { /* storage refused: the order falls back to names */ }
}

const label = (w: Pick<WorkspaceEntry, "name" | "slug">) => w.name?.trim() || w.slug;

/** Most recently used first (as recorded in this browser), then the rest by name. A browser with no record gets name order. */
export function orderWorkspaces<T extends Pick<WorkspaceEntry, "name" | "slug">>(list: T[], recent: Recent): T[] {
  return [...list].sort((a, b) => {
    const ra = recent[a.slug], rb = recent[b.slug];
    if (ra !== undefined && rb !== undefined && ra !== rb) return rb - ra;
    if (ra !== undefined && rb === undefined) return -1;
    if (rb !== undefined && ra === undefined) return 1;
    return label(a).localeCompare(label(b)) || a.slug.localeCompare(b.slug);
  });
}

/** The server builds switchUrl. The browser still follows only an http(s) URL whose path is the workspace sign-in. */
export function safeSwitchUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.pathname !== "/auth/login") return null;
    return u.href;
  } catch {
    return null;
  }
}

/** A logo is loaded only from the same origin as that entry's sign-in, at the public logo path. */
export function safeLogoUrl(raw: unknown, switchUrl: string | null): string | null {
  if (typeof raw !== "string" || !switchUrl) return null;
  try {
    const u = new URL(raw);
    return u.origin === new URL(switchUrl).origin && u.pathname === "/api/branding/logo" && !u.search && !u.hash ? u.href : null;
  } catch {
    return null;
  }
}

/** Keep only entries the menu can act on. A malformed one is dropped, so the menu never draws a dead row. */
export function parseWorkspaceList(body: unknown): WorkspaceEntry[] {
  const raw = (body as { workspaces?: unknown } | null)?.workspaces;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((w): WorkspaceEntry[] => {
    if (!w || typeof w !== "object") return [];
    const e = w as Record<string, unknown>;
    const switchUrl = safeSwitchUrl(e.switchUrl);
    if (typeof e.slug !== "string" || !SLUG.test(e.slug) || !switchUrl) return [];
    return [{
      slug: e.slug,
      name: typeof e.name === "string" ? e.name : null,
      kind: e.kind === "guest" ? "guest" : "member",
      removalPending: e.removalPending === true,
      current: e.current === true,
      switchUrl,
      logoUrl: safeLogoUrl(e.logoUrl, switchUrl),
    }];
  });
}

/**
 * Colours for workspaces without a logo, each at least 4.5:1 against the white initial. The account
 * pages use the same table (WORKSPACE_AVATAR_COLORS).
 */
export const WORKSPACE_AVATAR_COLORS = [
  "#2563eb", "#7c3aed", "#c026d3", "#be185d", "#dc2626", "#c2410c", "#a16207", "#4d7c0f", "#047857", "#0e7490", "#475569",
] as const;

/** A workspace's generated colour: FNV-1a of its address (slug), so it is the same in the app and on the account pages. */
export function workspaceAvatarColor(seed: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return WORKSPACE_AVATAR_COLORS[(h >>> 0) % WORKSPACE_AVATAR_COLORS.length]!;
}

/** The letter drawn when a workspace has no logo (or its logo does not load). */
export function initialOf(name: string): string {
  const first = [...name.trim()][0];
  return first ? first.toLocaleUpperCase() : "?";
}

function safeStorage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}
