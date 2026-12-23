// @vitest-environment happy-dom
// A failed login-options fetch must not draw a guessed OIDC button: for a password-only tenant it leads
// to a raw JSON 404. `useQuery` is mocked directly to control isPending and isError.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const en = JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales/en.json"), "utf8"));
const copy = (key: string): string => lookup(en, key) as string;

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (k: string, v?: Record<string, string>) => (copy(k) ?? k).replace(/\{\{(\w+)\}\}/g, (_m, n) => v?.[n] ?? ""),
    i18n: { language: "en" },
  }),
}));
vi.mock("@simplewebauthn/browser", () => ({ startRegistration: vi.fn(), startAuthentication: vi.fn() }));
vi.mock("../data/queries", () => ({ useBranding: () => ({ data: { productName: "Wikistead" } }) }));

// LoginScreen's one react-query call is useLoginOptions, so mocking the module controls its state.
let queryState: { isPending: boolean; isError: boolean; data?: { methods: string[] }; refetch: () => void };
vi.mock("@tanstack/react-query", () => ({ useQuery: () => queryState }));

const { LoginScreen } = await import("./LoginScreen");

let host: HTMLDivElement;
let root: Root;
function draw() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(LoginScreen)); });
  return host;
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

// Every button that could actually start a top-level navigation (a real sign-in button), excluding
// chrome (theme/language toggles) and retry (LoadFailed's action).
function doorButtons(el: HTMLElement): HTMLButtonElement[] {
  return Array.from(el.querySelectorAll("button")).filter((b) => {
    const id = b.getAttribute("data-testid") ?? "";
    return id === "login-signin" || id.startsWith("login-conn-") || id === "login-saml";
  }) as HTMLButtonElement[];
}

describe("tells loading apart from a failed login-options fetch", () => {
  it("success (a real oidc method) renders the ordinary sign-in button", () => {
    queryState = { isPending: false, isError: false, data: { methods: ["oidc"] }, refetch: vi.fn() };
    const el = draw();
    expect(el.querySelector('[data-testid="login-signin"]'), "the ordinary sign-in button must still render on success").toBeTruthy();
    expect(el.querySelector('[data-testid="login-options-loading"]')).toBeNull();
    expect(el.querySelector('[data-testid="login-options-failed"]')).toBeNull();
  });

  it("pending shows a loading state, never a guessed button", () => {
    queryState = { isPending: true, isError: false, data: undefined, refetch: vi.fn() };
    const el = draw();
    expect(el.querySelector('[data-testid="login-options-loading"]'), "a pending fetch must read as loading").toBeTruthy();
    expect(doorButtons(el), "no sign-in button before the fetch settles").toHaveLength(0);
    expect(el.querySelector('[data-testid="login-none"]')).toBeNull();
  });

  it("a failed fetch shows LoadFailed with a working retry, no button and no raw JSON", () => {
    const refetch = vi.fn();
    queryState = { isPending: false, isError: true, data: undefined, refetch };
    const el = draw();

    expect(el.querySelector('[data-testid="login-options-failed"]'), "must render LoadFailed on error").toBeTruthy();
    // With no button there is no way to navigate to `/auth/login` and its raw 404.
    expect(doorButtons(el), "no sign-in button on error").toHaveLength(0);
    expect(el.querySelector('[data-testid="login-none"]'), "the empty-success message must not stand in for an error").toBeNull();

    const retry = el.querySelector('[data-testid="login-options-failed-retry"]') as HTMLButtonElement;
    expect(retry).toBeTruthy();
    act(() => { retry.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});
