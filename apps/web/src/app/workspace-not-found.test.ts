// @vitest-environment happy-dom
// A host with no workspace gets `workspace_not_found` from login-options, and the login screen says so
// without a retry and, when accounts exist, links to the user's workspaces page.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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

const { LoginScreen } = await import("./LoginScreen");

let host: HTMLDivElement;
let root: Root;
async function draw(answer: { status: number; body: unknown }) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    calls.push(String(url));
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/problem+json" } });
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root = createRoot(host);
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(LoginScreen)));
  });
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return { el: host, calls };
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

const notFound = (accountHomeUrl: string | null) => ({
  status: 404,
  body: { type: "https://docs.wikistead.com/reference/errors/#workspace_not_found", title: "Workspace not found", status: 404, detail: "tenant not found", code: "workspace_not_found", error: "tenant not found", accountHomeUrl },
});

describe("unknown workspace host", () => {
  it("shows the not-found card with a workspaces link and no sign-in", async () => {
    const { el, calls } = await draw(notFound("https://app.example.test/accounts/continue"));
    expect(calls.some((u) => u.endsWith("/auth/login-options"))).toBe(true);
    const card = el.querySelector('[data-testid="workspace-not-found"]');
    expect(card, "the not-found card").not.toBeNull();
    expect(card!.querySelector("h1")?.textContent).toBe(copy("auth.workspaceNotFoundTitle"));
    expect(card!.textContent).toContain(window.location.host);
    expect(el.querySelector('[data-testid="workspace-not-found-your-workspaces"]')?.getAttribute("href")).toBe("https://app.example.test/accounts/continue");
    expect(el.querySelector('[data-testid="login-options-failed"]'), "not a load failure").toBeNull();
    expect(el.querySelector('[data-testid="login-card"]'), "sign-in card shown").toBeNull();
  });

  it("shows no link without accounts (self-host)", async () => {
    const { el } = await draw(notFound(null));
    expect(el.querySelector('[data-testid="workspace-not-found"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="workspace-not-found-your-workspaces"]')).toBeNull();
  });

  it("ignores account links other than the workspaces page", async () => {
    for (const bad of ["javascript:alert(1)", "https://evil.test/phish", "https://app.example.test/accounts/continue/../x?y"]) {
      const { el } = await draw(notFound(bad));
      expect(el.querySelector('[data-testid="workspace-not-found"]'), bad).not.toBeNull();
      expect(el.querySelector('[data-testid="workspace-not-found-your-workspaces"]'), bad).toBeNull();
      act(() => root.unmount());
      host.remove();
    }
  });

  it("treats a generic 404 as a load failure with retry", async () => {
    const { el } = await draw({ status: 404, body: { code: "not_found", error: "not found" } });
    expect(el.querySelector('[data-testid="login-options-failed"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="workspace-not-found"]')).toBeNull();
  });
});
