// @vitest-environment happy-dom
// The share dialog must not keep showing who could open a page before it changed.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

let isPublic = true;
let failWrites = false;
vi.mock("./apiClient", () => ({
  apiFetch: vi.fn(async (path: string, _token: string, init?: { method?: string }) => {
    if (init?.method) {
      isPublic = false; // the server applied the change
      if (failWrites) throw new Error("partly applied");
      return null;
    }
    return path.endsWith("/public") ? { public: isPublic, effectivePublic: isPublic } : null;
  }),
  assetUrl: (u: string) => u,
}));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "" }) }));

const { usePagePublic, useSetPrivate, useBulkSetPageVisibility } = await import("./queries");
const { queryClient } = await import("./queryClient");

let shown: boolean | undefined;
let act_: { private: (v: boolean) => Promise<unknown>; bulk: () => Promise<unknown> };
function Dialog() { shown = usePagePublic("p1").data?.public; return null; }
function Actions() {
  const one = useSetPrivate("p1"), many = useBulkSetPageVisibility();
  act_ = { private: one.mutateAsync, bulk: () => many.mutateAsync({ spaceId: "s", pageIds: ["p1"], makePrivate: true }) };
  return null;
}

const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const root = createRoot(document.createElement("div"));
const draw = async (open: boolean) => {
  act(() => root.render(createElement(QueryClientProvider, { client: queryClient },
    createElement(Actions), open ? createElement(Dialog) : null)));
  await settle();
};

beforeEach(async () => { isPublic = true; failWrites = false; queryClient.clear(); shown = undefined; await draw(false); });

describe("sharing state", () => {
  it("is read again when the dialog is reopened", async () => {
    await draw(true);
    expect(shown).toBe(true);
    await draw(false);
    isPublic = false; // changed from another tab or the API
    await draw(true);
    expect(shown).toBe(false);
  });

  it.each([
    ["making one page private fails part way", async () => { failWrites = true; await act_.private(true).catch(() => {}); }],
    ["pages are made private in bulk", async () => { await act_.bulk(); }],
  ])("is read again when %s", async (_name, change) => {
    await draw(true);
    expect(shown).toBe(true);
    await act(change);
    await settle();
    expect(shown).toBe(false);
  });
});
