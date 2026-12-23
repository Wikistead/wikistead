// @vitest-environment happy-dom
//
// reachedForKey and the reach effect in useLazyPageTree. react-query and apiFetch are mocked so the
// hook itself runs and the effect's call site is exercised along with the key function.
import { describe, expect, it, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

const fetchCalls: string[] = [];
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: undefined, isLoading: false, isError: false }),
  useQueries: () => [],
  useQueryClient: () => ({ getQueryData: () => undefined, setQueryData: () => {} }),
}));
vi.mock("../data/apiClient", () => ({
  apiFetch: async (url: string) => {
    fetchCalls.push(url);
    return null; // no path found. The effect's own dedup/key logic is under test and the walk is not.
  },
}));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok" }) }));

const { reachedForKey, useLazyPageTree } = await import("./lazy-tree");

afterEach(() => {
  fetchCalls.length = 0;
  vi.clearAllMocks();
});

// The reach effect's key must include the space: a page opened before its space is known can have its
// space corrected, and a page-only key would skip the reach for the correct space.
describe("reachedForKey names the space, not just the page", () => {
  it("the same page in two different spaces produces two different keys", () => {
    const wrongSpace = reachedForKey("space-wrong", "page-1");
    const correctSpace = reachedForKey("space-correct", "page-1");
    expect(wrongSpace, "a space correction must not collide with the prior, wrong space's key")
      .not.toBe(correctSpace);
  });

  it("the same space and page produce the same key", () => {
    expect(reachedForKey("space-a", "page-1")).toBe(reachedForKey("space-a", "page-1"));
  });

  it("different pages in the same space produce different keys", () => {
    expect(reachedForKey("space-a", "page-1")).not.toBe(reachedForKey("space-a", "page-2"));
  });
});

describe("the reach effect re-fires on a space correction", () => {
  function Probe({ spaceId }: { spaceId: string }) {
    useLazyPageTree(spaceId, "page-1");
    return null;
  }

  it("re-fires the /path fetch for the new space when the same page's space is corrected", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => { root.render(createElement(Probe, { spaceId: "space-wrong" })); });
    await act(async () => { root.render(createElement(Probe, { spaceId: "space-correct" })); });
    expect(fetchCalls, "the corrected space's own /path must be fetched, not silently skipped as 'already reached'")
      .toEqual([
        "/spaces/space-wrong/pages/page-1/path?limit=30",
        "/spaces/space-correct/pages/page-1/path?limit=30",
      ]);
  });

  it("does not re-fire when the same space and page re-render", async () => {

    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => { root.render(createElement(Probe, { spaceId: "space-a" })); });
    await act(async () => { root.render(createElement(Probe, { spaceId: "space-a" })); });
    expect(fetchCalls, "an unrelated re-render with the same (space, page) must not re-fetch").toEqual([
      "/spaces/space-a/pages/page-1/path?limit=30",
    ]);
  });
});
