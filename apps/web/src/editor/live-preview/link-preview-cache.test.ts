import { describe, expect, it, vi } from "vitest";
import { createExcerptCache } from "./link-preview-cache";

// The hover card's excerpt is fetched once per page id.
describe("createExcerptCache", () => {
  it("fetches an id once, however many callers ask (concurrently or later)", async () => {
    const fetcher = vi.fn(async (id: string) => ({ title: `T ${id}`, excerpt: "body", space: "Eng" }));
    const cache = createExcerptCache(fetcher);
    const [a, b] = await Promise.all([cache.get("p1"), cache.get("p1")]);
    await cache.get("p1");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(a).toEqual({ title: "T p1", excerpt: "body", space: "Eng" });
    expect(b).toBe(a);
    expect(cache.peek("p1")).toBe(a);
  });

  it("keys by page id", async () => {
    const fetcher = vi.fn(async (id: string) => ({ title: id, excerpt: null }));
    const cache = createExcerptCache(fetcher);
    await cache.get("a");
    await cache.get("b");
    expect(fetcher.mock.calls.map((c) => c[0])).toEqual(["a", "b"]);
  });

  it("keeps the server's uniform not-found (null): asking again gets the same answer", async () => {
    const fetcher = vi.fn(async () => null);
    const cache = createExcerptCache(fetcher);
    expect(await cache.get("gone")).toBeNull();
    expect(await cache.get("gone")).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cache.peek("gone")).toBeNull();
  });

  it("evicts a transient failure so the next hover retries", async () => {
    const fetcher = vi.fn()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({ title: "Back", excerpt: "ok" });
    const cache = createExcerptCache(fetcher);
    expect(await cache.get("p")).toBeNull();
    expect(cache.peek("p")).toBeUndefined();
    expect(await cache.get("p")).toEqual({ title: "Back", excerpt: "ok" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
