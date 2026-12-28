// Host-side transclude resolver, with an injected fetcher. Every failure (404, 422 cycle/depth, empty
// ref, missing content) returns null, so "denied" and "absent" look the same.
import { describe, it, expect } from "vitest";
import { makeTranscludeResolver } from "./transclude-resolver";

function stub(res: Response | (() => Promise<never>)) {
  const calls: string[] = [];
  const fetcher = async (url: string) => {
    calls.push(url);
    if (typeof res === "function") return res();
    return res;
  };
  return { fetcher, calls };
}

describe("makeTranscludeResolver", () => {
  it("returns the referenced page content on 200, hitting the host-scoped route with the ref id", async () => {
    const { fetcher, calls } = stub(new Response(JSON.stringify({ content: "# Hello" }), { status: 200 }));
    const out = await makeTranscludeResolver("tok", "host-1", fetcher)("ref-2");
    expect(out).toBe("# Hello");
    expect(calls[0]).toMatch(/\/pages\/host-1\/transclude\/ref-2$/);
  });

  it("returns null for 404 (denied) and 422 (cycle/depth)", async () => {
    expect(await makeTranscludeResolver("t", "h", stub(new Response("{}", { status: 404 })).fetcher)("r")).toBeNull();
    expect(await makeTranscludeResolver("t", "h", stub(new Response("{}", { status: 422 })).fetcher)("r")).toBeNull();
  });

  it("returns null for an empty ref without fetching", async () => {
    const { fetcher, calls } = stub(new Response(JSON.stringify({ content: "x" }), { status: 200 }));
    expect(await makeTranscludeResolver("t", "h", fetcher)("   ")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("rejects when nothing answered, so the block can offer a retry", async () => {
    await expect(makeTranscludeResolver("t", "h", stub(() => Promise.reject(new Error("offline"))).fetcher)("r")).rejects.toThrow("offline");
    for (const status of [429, 502, 503, 504]) {
      await expect(makeTranscludeResolver("t", "h", stub(new Response("{}", { status })).fetcher)("r")).rejects.toThrow();
    }
  });

  it("returns null when 200 but the body has no content string", async () => {
    expect(await makeTranscludeResolver("t", "h", stub(new Response("{}", { status: 200 })).fetcher)("r")).toBeNull();
  });
});
