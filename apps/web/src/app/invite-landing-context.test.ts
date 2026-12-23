// @vitest-environment happy-dom
//
// The invite page shows who invited the user, to which workspace and role, in the same signed-out card
// as the login screen.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const bundles = Object.fromEntries(["en", "ja"].map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));
let lang = "ja";
const copy = (key: string): string => lookup(bundles[lang], key) as string;

let doors: unknown = null;
vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (k: string, v?: Record<string, string>) => (copy(k) ?? k).replace(/\{\{(\w+)\}\}/g, (_m, n) => v?.[n] ?? ""),
    i18n: { language: lang },
  }),
}));
vi.mock("@simplewebauthn/browser", () => ({ startRegistration: vi.fn(), startAuthentication: vi.fn() }));
vi.mock("../data/queries", () => ({
  useBranding: () => ({ data: { productName: "Wikistead", displayName: "Acme Docs" } }),
  // the landing reads the shared invite-doors hook (data/queries) instead of running its own query
  useInviteDoors: () => ({ data: doors, isSuccess: true, isError: false, refetch: vi.fn() }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: doors, isSuccess: true, isError: false, refetch: vi.fn() }),
}));

const { InviteLanding } = await import("./InviteLanding");

let host: HTMLDivElement;
let root: Root;
function render(): HTMLDivElement {
  window.history.replaceState(null, "", "/invite?token=inv_abc");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root.render(createElement(InviteLanding)); });
  return host;
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  window.history.replaceState(null, "", "/");
});

const base = {
  email: "ana@example.test", password: true, passwordNeedsCode: false,
  connections: [{ id: "c1", kind: "oidc", label: null, brand: "google" }],
};

describe("who, where and as what", () => {
  it("names the inviter, the workspace and a custom role as its author typed it (ja)", () => {
    lang = "ja";
    doors = { ...base, workspace: "Acme Docs", role: "writer", roleKind: "custom", inviter: "Ana" };
    const ctx = render().querySelector('[data-testid="invite-context"]');
    expect(ctx?.textContent).toBe("Ana さんが Acme Docs に招待しています（writer）");
  });

  it("without an inviter name it still names the workspace, and a built-in tier reads localized", () => {
    // built-in roles are localized
    lang = "ja";
    doors = { ...base, workspace: "acme", role: "member", roleKind: "builtin", inviter: null };
    expect(render().querySelector('[data-testid="invite-context"]')?.textContent).toBe("acme に招待されています（メンバー）");
  });

  it("does not translate a custom role named like a built-in one", () => {
    lang = "ja";
    doors = { ...base, workspace: "acme", role: "member", roleKind: "custom", inviter: null };
    expect(render().querySelector('[data-testid="invite-context"]')?.textContent).toBe("acme に招待されています（member）");
  });

  it("an older server that does not say which kind shows the role exactly as sent", () => {
    lang = "ja";
    doors = { ...base, workspace: "acme", role: "member", inviter: null };
    expect(render().querySelector('[data-testid="invite-context"]')?.textContent).toBe("acme に招待されています（member）");
  });

  it("shows no context line when an older server omits the workspace", () => {
    lang = "en";
    doors = { ...base };
    const el = render();
    expect(el.querySelector('[data-testid="invite-context"]')).toBeNull();
    expect(el.querySelector('[data-testid="invite-email"]')?.textContent).toBe("Invitation for ana@example.test");
  });

  it("is the login screen's signed-out card with the tenant brand and no inline styles", () => {
    lang = "en";
    doors = { ...base, workspace: "Acme Docs", role: "member", inviter: "Ana" };
    const el = render();
    const card = el.querySelector('[data-testid="invite-card"]');
    expect(card).not.toBeNull();
    expect(card!.querySelector('[data-testid="auth-brand"]')?.textContent).toBe("Acme Docs");
    expect(el.querySelectorAll("[style]").length, "inline styles left on the invite page").toBe(0);
    expect(el.querySelector('[data-testid="auth-or"]'), "the provider buttons and the password form are separated").not.toBeNull();
  });
});
