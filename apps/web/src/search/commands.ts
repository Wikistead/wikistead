// The palette's non-search half: commands, `>` mode, shortcut labels and recent pages. Nothing here
// decides access: commands use existing routes, and each recent page is re-fetched before it shows.

// ── query mode ──────────────────────────────────────────────────────────────────────────────────

export type PaletteQuery = { mode: "search"; term: string } | { mode: "commands"; term: string };

// A leading `>` switches the palette to commands (as in VS Code). Anything else is a page search.
export function parsePaletteQuery(input: string): PaletteQuery {
  const trimmed = input.trimStart();
  if (trimmed.startsWith(">")) return { mode: "commands", term: trimmed.slice(1).trim() };
  return { mode: "search", term: input };
}

// ── commands ────────────────────────────────────────────────────────────────────────────────────

export type CommandId =
  | "new-page"
  | "new-page-from-template"
  | "account-settings"
  | "admin"
  | "recent-changes"
  | "templates"
  | "toggle-theme"
  | "keyboard-shortcuts";

export interface PaletteCommand {
  id: CommandId;
  labelKey: string;
}

export interface CommandContext {
  // Whether the active space allows creating a page (same condition as the sidebar's button).
  canCreatePage: boolean;
  // Whether at least one admin screen is available to the caller (same rule as the user menu).
  canEnterAdmin: boolean;
  // What the theme toggle would switch to, so the row names its destination.
  resolvedTheme: "light" | "dark";
}

// The command list, in display order. Only commands the caller can use are returned.
export function availableCommands(ctx: CommandContext): PaletteCommand[] {
  const out: PaletteCommand[] = [];
  if (ctx.canCreatePage) {
    out.push({ id: "new-page", labelKey: "sidebar.newPage" });
    out.push({ id: "new-page-from-template", labelKey: "templatePicker.title" });
  }
  out.push({ id: "recent-changes", labelKey: "recentChanges.title" });
  out.push({ id: "templates", labelKey: "templates.title" });
  out.push({ id: "account-settings", labelKey: "userMenu.accountSettings" });
  out.push({ id: "keyboard-shortcuts", labelKey: "account.shortcuts" });
  if (ctx.canEnterAdmin) out.push({ id: "admin", labelKey: "userMenu.tenantAdmin" });
  out.push({ id: "toggle-theme", labelKey: ctx.resolvedTheme === "dark" ? "search.themeToLight" : "search.themeToDark" });
  return out;
}

// Case-insensitive substring match over the translated label (and the id, so `>theme` also works
// in a locale whose label does not contain the English word).
export function filterCommands(cmds: PaletteCommand[], term: string, label: (c: PaletteCommand) => string): PaletteCommand[] {
  const q = term.trim().toLowerCase();
  if (!q) return cmds;
  return cmds.filter((c) => label(c).toLowerCase().includes(q) || c.id.replace(/-/g, " ").includes(q));
}

// Navigation command targets: the app's existing routes.
export const COMMAND_ROUTES: Partial<Record<CommandId, string>> = {
  "account-settings": "/settings/account",
  "keyboard-shortcuts": "/settings/account/editor",
  admin: "/admin",
  "recent-changes": "/changes",
  templates: "/templates",
};

// ── OS-specific shortcut label ──────────────────────────────────────────────────────────────────

interface NavigatorLike {
  userAgentData?: { platform?: string } | undefined;
  platform?: string;
  userAgent?: string;
}

// Apple platforms show ⌘, everything else Ctrl. Checks `userAgentData.platform`, then `platform`,
// then the UA string. Without a navigator (tests) it defaults to not-Mac.
export function isApplePlatform(nav: NavigatorLike | undefined = typeof navigator === "undefined" ? undefined : navigator): boolean {
  if (!nav) return false;
  const p = nav.userAgentData?.platform || nav.platform || nav.userAgent || "";
  return /mac|iphone|ipad|ipod/i.test(p);
}

const MAC_SYMBOL: Record<string, string> = { Mod: "⌘", Meta: "⌘", Ctrl: "⌃", Alt: "⌥", Shift: "⇧" };

// Render a chord (`Mod-k`, `Ctrl-Alt-v`, …) the way the platform writes it: `⌘K` on Mac, `Ctrl K`
// elsewhere. Display only. Matching stays in keybindings.eventMatches.
export function formatShortcut(chord: string, mac: boolean): string {
  if (!chord) return "";
  const parts = chord.split("-");
  const base = parts.pop() ?? "";
  const key = base.length === 1 ? base.toUpperCase() : base;
  if (mac) return parts.map((m) => MAC_SYMBOL[m] ?? m).join("") + key;
  return [...parts.map((m) => (m === "Mod" ? "Ctrl" : m)), key].join(" ");
}

// ── recently opened pages (device-local) ────────────────────────────────────────────────────────
//
// Only page ids are stored, because titles would outlive a revoked grant or a sign-out.

export const RECENT_PAGES_LIMIT = 10;
const RECENT_PAGES_PREFIX = "wks:recent-pages:";

// One list per workspace and user, so a shared browser never mixes histories.
export function recentPagesKey(tenantId: string, sub: string): string {
  return `${RECENT_PAGES_PREFIX}${tenantId}:${sub}`;
}

export function readRecentPages(key: string): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, RECENT_PAGES_LIMIT) : [];
  } catch {
    return [];
  }
}

function writeRecentPages(key: string, ids: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(ids.slice(0, RECENT_PAGES_LIMIT)));
  } catch {
    /* storage unavailable (private mode, quota), and recents are best-effort */
  }
}

// Most-recent first, deduped, capped.
export function recordRecentPage(key: string, id: string): void {
  if (!id) return;
  writeRecentPages(key, [id, ...readRecentPages(key).filter((x) => x !== id)]);
}

// Drop an entry the server returned 404 for (no access, or deleted).
export function forgetRecentPage(key: string, id: string): void {
  const list = readRecentPages(key);
  const next = list.filter((x) => x !== id);
  if (next.length !== list.length) writeRecentPages(key, next);
}

// On sign-out, remove every recents list on this device (all workspaces and users).
export function clearAllRecentPages(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(RECENT_PAGES_PREFIX)) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    /* storage unavailable, so nothing was stored either */
  }
}
