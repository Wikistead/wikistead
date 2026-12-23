// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  parsePaletteQuery, availableCommands, filterCommands, formatShortcut, isApplePlatform,
  readRecentPages, recordRecentPage, forgetRecentPage, clearAllRecentPages, recentPagesKey, RECENT_PAGES_LIMIT, COMMAND_ROUTES,
} from "./commands";

beforeEach(() => localStorage.clear());

describe("parsePaletteQuery", () => {
  it("a leading > switches to commands and strips the marker", () => {
    expect(parsePaletteQuery(">")).toEqual({ mode: "commands", term: "" });
    expect(parsePaletteQuery("  > theme ")).toEqual({ mode: "commands", term: "theme" });
  });
  it("anything else is a page search, unchanged", () => {
    expect(parsePaletteQuery("a > b")).toEqual({ mode: "search", term: "a > b" });
    expect(parsePaletteQuery("")).toEqual({ mode: "search", term: "" });
  });
});

describe("availableCommands", () => {
  const ids = (ctx: Parameters<typeof availableCommands>[0]) => availableCommands(ctx).map((c) => c.id);
  it("offers create only in an editable space, admin only with an open admin surface", () => {
    expect(ids({ canCreatePage: false, canEnterAdmin: false, resolvedTheme: "light" })).toEqual([
      "recent-changes", "templates", "account-settings", "keyboard-shortcuts", "toggle-theme",
    ]);
    const all = ids({ canCreatePage: true, canEnterAdmin: true, resolvedTheme: "light" });
    expect(all).toContain("new-page");
    expect(all).toContain("new-page-from-template");
    expect(all).toContain("admin");
    expect(all.length).toBe(8);
  });
  it("the theme row names its destination", () => {
    const label = (theme: "light" | "dark") => availableCommands({ canCreatePage: false, canEnterAdmin: false, resolvedTheme: theme }).find((c) => c.id === "toggle-theme")!.labelKey;
    expect(label("light")).toBe("search.themeToDark");
    expect(label("dark")).toBe("search.themeToLight");
  });
  it("every navigation command routes to an existing app path", () => {
    expect(COMMAND_ROUTES).toEqual({
      "account-settings": "/settings/account",
      "keyboard-shortcuts": "/settings/account/editor",
      admin: "/admin",
      "recent-changes": "/changes",
      templates: "/templates",
    });
  });
});

describe("filterCommands", () => {
  const cmds = availableCommands({ canCreatePage: true, canEnterAdmin: false, resolvedTheme: "light" });
  const label = (c: { labelKey: string }) => ({ "sidebar.newPage": "New page", "search.themeToDark": "Switch to dark theme" } as Record<string, string>)[c.labelKey] ?? c.labelKey;
  it("matches the translated label case-insensitively", () => {
    expect(filterCommands(cmds, "DARK", label).map((c) => c.id)).toEqual(["toggle-theme"]);
  });
  it("also matches the id words, so an English term works in any locale", () => {
    expect(filterCommands(cmds, "theme", () => "テーマ").map((c) => c.id)).toEqual(["toggle-theme"]);
  });
  it("an empty term keeps every command", () => {
    expect(filterCommands(cmds, " ", label)).toEqual(cmds);
  });
});

describe("OS shortcut label", () => {
  it("detects Apple platforms from userAgentData, platform, then UA", () => {
    expect(isApplePlatform({ userAgentData: { platform: "macOS" } })).toBe(true);
    expect(isApplePlatform({ platform: "MacIntel" })).toBe(true);
    expect(isApplePlatform({ userAgent: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)" })).toBe(true);
    expect(isApplePlatform({ userAgentData: { platform: "Windows" } })).toBe(false);
    expect(isApplePlatform({ platform: "Linux x86_64" })).toBe(false);
    expect(isApplePlatform(undefined)).toBe(false);
  });
  it("renders ⌘K on Mac and Ctrl K elsewhere", () => {
    expect(formatShortcut("Mod-k", true)).toBe("⌘K");
    expect(formatShortcut("Mod-k", false)).toBe("Ctrl K");
    expect(formatShortcut("Ctrl-Alt-v", true)).toBe("⌃⌥V");
    expect(formatShortcut("Ctrl-Alt-v", false)).toBe("Ctrl Alt V");
    expect(formatShortcut("", false)).toBe("");
  });
});

describe("recent pages store", () => {
  const key = recentPagesKey("t1", "alice");
  it("is scoped per tenant and user", () => {
    recordRecentPage(key, "p1");
    expect(readRecentPages(recentPagesKey("t1", "bob"))).toEqual([]);
    expect(readRecentPages(recentPagesKey("t2", "alice"))).toEqual([]);
    expect(readRecentPages(key)).toEqual(["p1"]);
  });
  it("is most-recent first, deduped and capped", () => {
    for (let i = 0; i < RECENT_PAGES_LIMIT + 5; i++) recordRecentPage(key, `p${i}`);
    recordRecentPage(key, "p7");
    const list = readRecentPages(key);
    expect(list.length).toBe(RECENT_PAGES_LIMIT);
    expect(list[0]).toBe("p7");
    expect(list.filter((id) => id === "p7").length).toBe(1);
  });
  it("stores page ids only, never a title", () => {
    recordRecentPage(key, "p1");
    expect(localStorage.getItem(key)).toBe(JSON.stringify(["p1"]));
  });
  it("forget drops one entry", () => {
    recordRecentPage(key, "p1");
    recordRecentPage(key, "p2");
    forgetRecentPage(key, "p1");
    expect(readRecentPages(key)).toEqual(["p2"]);
  });
  it("clearAllRecentPages wipes every user's list and nothing else", () => {
    recordRecentPage(key, "p1");
    recordRecentPage(recentPagesKey("t2", "bob"), "p2");
    localStorage.setItem("wks.theme", "dark");
    clearAllRecentPages();
    expect(readRecentPages(key)).toEqual([]);
    expect(readRecentPages(recentPagesKey("t2", "bob"))).toEqual([]);
    expect(localStorage.getItem("wks.theme")).toBe("dark");
  });
  it("ignores garbage (including legacy objects with titles) and survives a throwing storage", () => {
    localStorage.setItem(key, "{not json");
    expect(readRecentPages(key)).toEqual([]);
    localStorage.setItem(key, JSON.stringify([{ id: "old", title: "Old title" }, 1, "", "ok"]));
    expect(readRecentPages(key)).toEqual(["ok"]);
    const boom = () => { throw new Error("denied"); };
    vi.stubGlobal("localStorage", { getItem: boom, setItem: boom, removeItem: boom, key: boom, length: 1 });
    try {
      expect(readRecentPages(key)).toEqual([]);
      expect(() => recordRecentPage(key, "p")).not.toThrow();
      expect(() => forgetRecentPage(key, "p")).not.toThrow();
      expect(() => clearAllRecentPages()).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
