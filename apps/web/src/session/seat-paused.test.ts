// A member whose seat the plan has paused sees the "seat paused" screen instead of the app, whether the
// pause is known at load or begins mid-session, and gets the app back without signing in again.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import "../i18n";
import { SessionProvider } from "./SessionProvider";
import { apiFetch } from "../data/apiClient";

let deactivated: boolean;
const requested: string[] = [];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let host: HTMLDivElement;
let root: Root;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
async function waitFor(selector: string): Promise<Element> {
  for (let i = 0; i < 60; i++) {
    const el = document.querySelector(selector);
    if (el) return el;
    await settle();
  }
  throw new Error(`never appeared: ${selector}\n${document.body.innerHTML.slice(0, 500)}`);
}
async function mount() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      createElement(SessionProvider, null, createElement("div", { "data-testid": "the-app" })))));
  });
}

beforeEach(() => {
  deactivated = false;
  requested.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const path = String(input).replace(/^.*\/api/, "");
    requested.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/auth/me") return json(200, { sub: "u1", role: "member", groups: [], deactivated });
    if (deactivated && path === "/spaces") return json(403, { code: "member_deactivated", message: "account deactivated by a plan change" });
    if (path === "/spaces") return json(200, []);
    return json(200, {});
  }));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("the seat-paused screen", () => {
  it("replaces the app at load, and offers export, leaving, deletion and sign-out", async () => {
    deactivated = true;
    await mount();
    await waitFor('[data-testid="seat-paused"]');
    expect(document.querySelector('[data-testid="the-app"]')).toBeNull();
    expect(document.querySelector("h1")!.textContent).toContain("paused");
    const options = await waitFor('[data-testid="seat-paused-options"]');
    expect(options.querySelectorAll("button").length).toBeGreaterThanOrEqual(3);
    (document.querySelector('[data-testid="seat-paused-sign-out"]') as HTMLButtonElement).click();
    await settle();
    expect(requested).toContain("POST /auth/logout");
  });

  it("appears mid-session on the first refused request", async () => {
    await mount();
    await waitFor('[data-testid="the-app"]');
    await act(async () => { await apiFetch("/spaces", ""); });
    expect(document.querySelector('[data-testid="seat-paused"]')).toBeNull();
    deactivated = true;
    await act(async () => { await apiFetch("/spaces", "").catch(() => {}); });
    await waitFor('[data-testid="seat-paused"]');
    expect(document.querySelector('[data-testid="the-app"]')).toBeNull();
  });

  it("shows the app for a member whose seat is active", async () => {
    await mount();
    await waitFor('[data-testid="the-app"]');
    expect(document.querySelector('[data-testid="seat-paused"]')).toBeNull();
  });
});
