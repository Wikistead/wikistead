// @vitest-environment happy-dom
//
// Disabling a bundled extension (e.g. mermaid) applies to guests and public pages too: they read
// GET /extensions/bundled-switches and mount the page body only after that read settles.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MERMAID_EXTENSION_ID } from "@wikistead/extensions";
import { isExtensionDisabled, isExtensionStateSettled, resetExtensionStateForTests } from "../editor/macros/registry";

let session: { status: string; token: string } = { status: "anon", token: "" };
vi.mock("../session/SessionProvider", () => ({ useSession: () => session }));
vi.mock("../extensions/installed", () => ({ applyInstalledExtensions: vi.fn() }));

const { ExtensionsApplier, EXTENSION_STATE_WAIT_MS } = await import("./ExtensionsApplier");

let root: Root | null = null;
let host: HTMLElement | null = null;
const calls: string[] = [];

function stubFetch(answers: Record<string, () => Response>) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    calls.push(url);
    const hit = Object.keys(answers).find((k) => url.endsWith(k));
    return hit ? answers[hit]!() : new Response("{}", { status: 404 });
  }));
}
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(QueryClientProvider, { client: qc }, createElement(ExtensionsApplier))); });
}
const flush = async () => { for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

beforeEach(() => { resetExtensionStateForTests(); calls.length = 0; });
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetExtensionStateForTests();
});

describe("the bundled switches reach readers who are not members", () => {
  it("switches mermaid off for a guest or public visitor", async () => {
    session = { status: "anon", token: "" };
    stubFetch({ "/extensions/bundled-switches": json({ disabledBundled: [MERMAID_EXTENSION_ID] }) });
    await mount();
    await flush();
    expect(calls.some((u) => u.endsWith("/extensions/bundled-switches"))).toBe(true);
    expect(calls.some((u) => u.endsWith("/extensions")), "the member-only list is not asked").toBe(false);
    expect(isExtensionDisabled(MERMAID_EXTENSION_ID)).toBe(true);
    expect(isExtensionStateSettled()).toBe(true);
  });

  it("applies the same switch for a member", async () => {
    session = { status: "authed", token: "tok" };
    stubFetch({ "/extensions": json({ disabledBundled: [MERMAID_EXTENSION_ID], frameOrigin: null, installed: [] }) });
    await mount();
    await flush();
    expect(calls.some((u) => u.endsWith("/extensions/bundled-switches"))).toBe(false);
    expect(isExtensionDisabled(MERMAID_EXTENSION_ID)).toBe(true);
  });

  it("settles with everything on when nothing is switched off", async () => {
    session = { status: "anon", token: "" };
    stubFetch({ "/extensions/bundled-switches": json({ disabledBundled: [] }) });
    await mount();
    await flush();
    expect(isExtensionStateSettled()).toBe(true);
    expect(isExtensionDisabled(MERMAID_EXTENSION_ID)).toBe(false);
  });

  it("settles with everything on after a failed read", async () => {
    session = { status: "anon", token: "" };
    stubFetch({ "/extensions/bundled-switches": json({ title: "boom" }, 500) });
    await mount();
    await flush();
    await flush();
    expect(isExtensionStateSettled()).toBe(true);
    expect(isExtensionDisabled(MERMAID_EXTENSION_ID)).toBe(false);
  });

  it("stops waiting after the timeout", async () => {
    session = { status: "anon", token: "" };
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    await mount();
    expect(isExtensionStateSettled()).toBe(false);
    await act(async () => { vi.advanceTimersByTime(EXTENSION_STATE_WAIT_MS); });
    expect(isExtensionStateSettled()).toBe(true);
  });
});
