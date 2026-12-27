// The workspace name block and switcher, rendered with a real React Query client (network, session and
// translations stubbed): when it is a button, menu ordering and navigation, hostile names, logo
// fallback, URL checks, and the product-only header.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

let answer: () => Promise<unknown>;
let branding: { displayName: string | null; logoUrl: string | null; productName?: string } = { displayName: "Acme", logoUrl: null };
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "" }) }));
vi.mock("../data/queries", () => ({ useBranding: () => ({ data: branding }) }));
vi.mock("../data/apiClient", () => ({
  apiFetch: (path: string) => { expect(path).toBe("/account/workspaces"); return answer(); },
  assetUrl: (p: string) => `https://acme.example.test/api${p}`,
}));
vi.mock("../ui/LoadFailed", () => ({ LoadFailed: () => createElement("span", { "data-testid": "load-failed" }) }));

const { WorkspaceSwitcher, workspaceNavigation } = await import("./WorkspaceSwitcher");
const W = await import("./workspace-switcher");
const { TenantBrand } = await import("../app/BrandLockup");

const entry = (slug: string, over: Record<string, unknown> = {}) => ({
  slug, name: slug.toUpperCase(), kind: "member", removalPending: false, current: false,
  switchUrl: `https://${slug}.example.test/auth/login?connection=platform`, logoUrl: `https://${slug}.example.test/api/branding/logo`, ...over,
});

let host: HTMLDivElement;
let root: Root;
async function draw() {
  host = document.createElement("div");
  document.body.appendChild(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root = createRoot(host);
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(WorkspaceSwitcher)));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return host;
}
// The menu is portalled, so the whole document is searched.
const q = (sel: string) => document.querySelector(sel);
const qa = (sel: string) => Array.from(document.querySelectorAll(sel));
async function click(el: Element | null) {
  await act(async () => {
    // The shared menu opens from the keyboard or pointer-down, not from a synthetic click.
    if (el!.getAttribute("data-testid") === "workspace-switcher") {
      el!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    } else el!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

beforeEach(() => { localStorage.clear(); branding = { displayName: "Acme", logoUrl: null }; });
afterEach(() => { act(() => root?.unmount()); host?.remove(); vi.restoreAllMocks(); });

describe("the workspace name block and when it becomes a switcher", () => {
  it("shows only the name on self-host or a non-account session (list route 404)", async () => {
    answer = () => Promise.reject(Object.assign(new Error("not found"), { status: 404 }));
    await draw();
    expect(q('[data-testid="workspace-name"]')?.textContent).toBe("Acme");
    expect(q('[data-testid="workspace-initial"]')?.textContent).toBe("A");
    expect(q('[data-testid="workspace-switcher"]')).toBeNull();
    expect(q("button")).toBeNull();
  });

  it("still shows just the name with one workspace", async () => {
    answer = async () => ({ workspaces: [entry("acme", { current: true })] });
    await draw();
    expect(q('[data-testid="workspace-name"]')?.textContent).toBe("Acme");
    expect(q('[data-testid="workspace-switcher"]')).toBeNull();
  });

  it("opens a menu that marks and records the current workspace with two or more", async () => {
    answer = async () => ({ workspaces: [entry("acme", { current: true }), entry("beta")] });
    await draw();
    expect(q('[data-testid="workspace-switcher"]')).not.toBeNull();
    expect(q('[data-testid="workspace-menu"]')).toBeNull();
    await click(q('[data-testid="workspace-switcher"]'));
    expect(qa('[data-testid="workspace-option"]').map((b) => b.getAttribute("data-slug"))).toEqual(["acme", "beta"]);
    expect(q('[data-slug="acme"]')?.getAttribute("aria-current")).toBe("true");
    expect(qa('[data-testid="workspace-option"]').map((b) => b.getAttribute("role"))).toEqual(["menuitem", "menuitem"]);
    // The shared menu's keyboard model: opening puts focus inside, on an entry or the menu itself.
    expect(q('[data-testid="workspace-menu"]')!.contains(document.activeElement)).toBe(true);
    expect(Object.keys(W.readRecentWorkspaces())).toEqual(["acme"]);
  });
});

describe("the menu", () => {
  it("orders by this browser's record then name, and leaves for the server's switchUrl", async () => {
    W.recordWorkspaceVisit("zeta", 2000);
    W.recordWorkspaceVisit("beta", 1000);
    answer = async () => ({ workspaces: [entry("alpha"), entry("beta"), entry("gamma", { current: true }), entry("zeta")] });
    await draw();
    await click(q('[data-testid="workspace-switcher"]'));
    // gamma is stamped now (current, on load) and comes first, then zeta and beta (recorded), then alpha (by name).
    expect(qa('[data-testid="workspace-option"]').map((b) => b.getAttribute("data-slug"))).toEqual(["gamma", "zeta", "beta", "alpha"]);
    const assign = vi.spyOn(workspaceNavigation, "assign").mockImplementation(() => {});
    await click(q('[data-slug="alpha"]'));
    expect(assign).toHaveBeenCalledWith("https://alpha.example.test/auth/login?connection=platform");
    expect(q('[data-testid="workspace-menu"]')).toBeNull();
  });

  it("shows a hostile name as text, a logo fallback, and removal and guest badges", async () => {
    answer = async () => ({ workspaces: [
      entry("acme", { current: true }),
      entry("evil", { name: '<img src=x onerror="globalThis.__pwned=1">', removalPending: true, kind: "guest" }),
    ] });
    await draw();
    await click(q('[data-testid="workspace-switcher"]'));
    const evil = q('[data-slug="evil"]')!;
    expect(evil.textContent).toContain('<img src=x onerror="globalThis.__pwned=1">');
    expect(evil.querySelectorAll("img[src='x']").length).toBe(0);
    expect(evil.querySelector('[data-testid="workspace-badge-removal"]')).not.toBeNull();
    expect(evil.querySelector('[data-testid="workspace-badge-guest"]')).not.toBeNull();
    const logo = evil.querySelector('[data-testid="workspace-logo"]')!;
    expect(logo.getAttribute("src")).toBe("https://evil.example.test/api/branding/logo");
    await act(async () => { logo.dispatchEvent(new Event("error")); });
    expect(evil.querySelector('[data-testid="workspace-logo"]')).toBeNull();
    expect(evil.querySelector('[data-testid="workspace-initial"]')?.textContent).toBe("<");
  });

  it("a workspace without a logo gets the generated avatar", async () => {
    answer = async () => ({ workspaces: [entry("acme", { current: true, logoUrl: null }), entry("plain", { name: "Plain", logoUrl: null })] });
    await draw();
    await click(q('[data-testid="workspace-switcher"]'));
    const row = q('[data-slug="plain"]')!;
    expect(row.querySelector("img")).toBeNull();
    const tile = row.querySelector<HTMLElement>('[data-testid="workspace-initial"]')!;
    expect(tile.textContent).toBe("P");
    expect(tile.getAttribute("aria-hidden")).toBe("true");
    // The initial's box is trimmed to cap height and baseline so flex centres the letter. text-box-trim
    // does not reach a flex container's anonymous text, so the glyph needs its own element.
    const glyph = tile.firstElementChild as HTMLElement;
    expect(glyph?.textContent).toBe("P");
    expect(glyph.className.split(/\s+/)).toContain("[text-box:trim-both_cap_alphabetic]");
    const colour = W.workspaceAvatarColor("plain");
    const rgb = `rgb(${[1, 3, 5].map((i) => parseInt(colour.slice(i, i + 2), 16)).join(", ")})`;
    expect([colour, rgb]).toContain(tile.style.backgroundColor);
    // The top block for this workspace uses the same seed, so it matches its menu row.
    const block = (q('[data-testid="workspace-switcher"] [data-testid="workspace-initial"]') as HTMLElement).style.backgroundColor;
    expect(block).toBeTruthy();
    expect(block).toBe((q('[data-slug="acme"] [data-testid="workspace-initial"]') as HTMLElement).style.backgroundColor);
  });

  it("an entry whose switchUrl is not an http(s) sign-in is dropped, so it can never be followed", async () => {
    answer = async () => ({ workspaces: [
      entry("acme", { current: true }), entry("beta"),
      entry("bad", { switchUrl: "javascript:alert(1)" }), entry("worse", { switchUrl: "https://worse.example.test/elsewhere" }),
    ] });
    await draw();
    await click(q('[data-testid="workspace-switcher"]'));
    expect(qa('[data-testid="workspace-option"]').map((b) => b.getAttribute("data-slug")).sort()).toEqual(["acme", "beta"]);
  });
});

describe("URL checks", () => {
  it("safeSwitchUrl / safeLogoUrl", () => {
    expect(W.safeSwitchUrl("https://a.example.test/auth/login?connection=platform")).toBe("https://a.example.test/auth/login?connection=platform");
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "https://u:p@a.example.test/auth/login", "https://a.example.test/auth/login/x", "/auth/login", 7, null]) {
      expect(W.safeSwitchUrl(bad), String(bad)).toBeNull();
    }
    const sw = "https://a.example.test/auth/login?connection=platform";
    expect(W.safeLogoUrl("https://a.example.test/api/branding/logo", sw)).toBe("https://a.example.test/api/branding/logo");
    for (const bad of ["https://b.example.test/api/branding/logo", "https://a.example.test/api/files/x", "https://a.example.test/api/branding/logo?x=1", "javascript:1"]) {
      expect(W.safeLogoUrl(bad, sw), bad).toBeNull();
    }
  });

  // The account pages use the same table, so a workspace has the same colour in both places.
  it("workspaceAvatarColor matches the account pages for the same seeds", () => {
    expect(["acme", "beta", "globex", "example", "a", ""].map(W.workspaceAvatarColor))
      .toEqual(["#7c3aed", "#dc2626", "#c2410c", "#047857", "#4d7c0f", "#be185d"]);
    expect(new Set(Array.from({ length: 200 }, (_, i) => W.workspaceAvatarColor(`ws-${i}`))).size).toBe(W.WORKSPACE_AVATAR_COLORS.length);
  });

  it("falls back to name order in orderWorkspaces with no or a corrupt record", () => {
    const list = [{ slug: "b", name: "Bravo" }, { slug: "a", name: "alpha" }, { slug: "c", name: null }];
    expect(W.orderWorkspaces(list, {}).map((w) => w.slug)).toEqual(["a", "b", "c"]);
    localStorage.setItem(W.RECENT_WORKSPACES_KEY, "{not json");
    expect(W.readRecentWorkspaces()).toEqual({});
    localStorage.setItem(W.RECENT_WORKSPACES_KEY, JSON.stringify({ "Bad Slug": 1, ok: "x", good: 5 }));
    expect(W.readRecentWorkspaces()).toEqual({ good: 5 });
  });
});

describe("the header names the product, never the workspace", () => {
  it("shows productOnly as our lockup, a custom logo alone, or the renamed product's name", () => {
    const plain = renderToStaticMarkup(createElement(TenantBrand, { name: "Acme", productOnly: true }));
    expect(plain).not.toContain("Acme");
    expect(plain).toContain('data-testid="brand-mark"');
    const logo = renderToStaticMarkup(createElement(TenantBrand, { name: "Acme", logoUrl: "/branding/logo", productOnly: true }));
    expect(logo).toContain('data-testid="brand-logo"');
    expect(logo).not.toContain("Acme");
    expect(logo).not.toContain("<title>Wikistead</title>");
    const renamed = renderToStaticMarkup(createElement(TenantBrand, { name: "Acme", productName: "Acme Notes", logoUrl: "/branding/logo", productOnly: true }));
    expect(renamed).toMatch(/>Acme Notes<\/span>/);
    expect(renamed).not.toContain('data-testid="brand-mark"');
  });
});

describe("the sign-in screen's link", () => {

  it("safeAccountHomeUrl accepts only the account's workspaces page", async () => {
    vi.doMock("../app/AuthCard", () => ({ AuthCard: () => null }));
    const { safeAccountHomeUrl } = await import("../app/LoginScreen");
    expect(safeAccountHomeUrl("https://app.example.test/accounts/continue")).toBe("https://app.example.test/accounts/continue");
    for (const bad of [null, "javascript:alert(1)", "https://app.example.test/elsewhere", "//app.example.test/accounts/continue", "https://u:p@app.example.test/accounts/continue"]) {
      expect(safeAccountHomeUrl(bad), String(bad)).toBeNull();
    }
  });
});
