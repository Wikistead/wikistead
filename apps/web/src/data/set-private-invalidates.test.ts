// @vitest-environment happy-dom
// Making a page private also removes its public grant and guest links on the server, so useSetPrivate
// must invalidate those caches too.
import { describe, it, expect, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("./apiClient", () => ({ apiFetch: vi.fn(async () => null), assetUrl: (u: string) => u }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "" }) }));

const { useSetPrivate } = await import("./queries");

async function runSetPrivate(qc: QueryClient, makePrivate: boolean) {
  let mutateAsync: ((v: boolean) => Promise<unknown>) | null = null;
  function Probe() { mutateAsync = useSetPrivate("p1").mutateAsync; return null; }
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => { root.render(createElement(QueryClientProvider, { client: qc }, createElement(Probe))); });
  await act(async () => { await mutateAsync!(makePrivate); });
  act(() => root.unmount());
}

describe("useSetPrivate invalidation", () => {
  it("invalidates the page's public state and guest links only", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["page-public", "p1"], { public: true, effectivePublic: true });
    qc.setQueryData(["share-links", "page", "p1"], [{ id: "L1", capability: "view", expiresAt: null }]);
    qc.setQueryData(["share-links", "page", "p2"], [{ id: "L2", capability: "view", expiresAt: null }]);
    qc.setQueryData(["page-public", "p2"], { public: true, effectivePublic: true });

    await runSetPrivate(qc, true);

    expect(qc.getQueryState(["page-public", "p1"])?.isInvalidated, "the stripped public grant").toBe(true);
    expect(qc.getQueryState(["share-links", "page", "p1"])?.isInvalidated, "the revoked guest links").toBe(true);
    expect(qc.getQueryState(["share-links", "page", "p2"])?.isInvalidated, "another page's links").toBe(false);
    expect(qc.getQueryState(["page-public", "p2"])?.isInvalidated, "another page's public state").toBe(false);
  });
});
