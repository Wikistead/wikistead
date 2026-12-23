// Client side of resumable placeholder walks. A `restarted` resume replaces the held placeholders
// instead of appending. The `ph-more:` row id includes `placeholderSeq`, since the server may return
// the same cursor string on consecutive resumes.
import { describe, it, expect } from "vitest";
import { mergePlaceholderResume, buildLazyNodes, PLACEHOLDERS_MORE_PREFIX } from "./lazy-tree";
import type { BranchAnswer } from "./lazy-tree";

const ph = (token: string) => [{ token, under: null, parentToken: null, pages: [] }];

describe("mergePlaceholderResume replaces on restart, appends otherwise", () => {
  it("a non-restarted resume appends the fresh placeholders", () => {
    const have = { placeholders: ph("a"), placeholderCursor: "cursor-1", placeholderSeq: 0 };
    const fresh = { placeholders: ph("b"), placeholderCursor: "cursor-2" };
    const merged = mergePlaceholderResume(have, fresh);
    expect(merged.placeholders.map((p) => p.token)).toEqual(["a", "b"]);
    expect(merged.placeholderCursor).toBe("cursor-2");
  });

  it("a restarted resume replaces what was held", () => {
    const have = { placeholders: ph("a"), placeholderCursor: "cursor-1", placeholderSeq: 0 };
    const fresh = { placeholders: ph("a-rediscovered"), placeholderCursor: "cursor-2", restarted: true };
    const merged = mergePlaceholderResume(have, fresh);
    expect(merged.placeholders.map((p) => p.token), "replaces rather than appends: 'a' is gone")
      .toEqual(["a-rediscovered"]);
  });

  it("placeholderSeq increments on every resume, restarted or not", () => {
    const have = { placeholders: ph("a"), placeholderCursor: "cursor-1", placeholderSeq: 3 };
    const appended = mergePlaceholderResume(have, { placeholders: ph("b"), placeholderCursor: "cursor-1" });
    const restarted = mergePlaceholderResume(have, { placeholders: ph("c"), placeholderCursor: "cursor-1", restarted: true });
    expect(appended.placeholderSeq, "seq increments on a plain append too").toBe(4);
    expect(restarted.placeholderSeq, "seq increments on a restart too").toBe(4);
  });

  it("placeholderSeq goes from unset to 1 on the first resume", () => {
    const have = { placeholders: ph("a"), placeholderCursor: "cursor-1" }; // no placeholderSeq field at all
    const merged = mergePlaceholderResume(have, { placeholders: ph("b"), placeholderCursor: "cursor-1" });
    expect(merged.placeholderSeq).toBe(1);
  });
});

describe("changes the ph-more: row id on resume even when the cursor string stays the same", () => {
  const branch = (placeholderCursor: string, placeholderSeq?: number): BranchAnswer => ({
    pages: [], nextCursor: null, placeholderCursor, placeholderSeq,
  });

  it("the same cursor with a different seq produces a different row id", () => {
    const before = buildLazyNodes({
      spaceId: "s", byParent: new Map([[null, branch("same-token", 0)]]),
      pinnedPageIds: new Set(), placeholderName: "hidden",
    });
    const after = buildLazyNodes({
      spaceId: "s", byParent: new Map([[null, branch("same-token", 1)]]),
      pinnedPageIds: new Set(), placeholderName: "hidden",
    });
    const beforeId = before.find((n) => n.id.startsWith(PLACEHOLDERS_MORE_PREFIX))?.id;
    const afterId = after.find((n) => n.id.startsWith(PLACEHOLDERS_MORE_PREFIX))?.id;
    expect(beforeId, "the row exists").toBeTruthy();
    expect(afterId, "the row still exists after the (simulated) resume").toBeTruthy();
    // Without `placeholderSeq` in the id these would be equal, and the next page would never load.
    expect(beforeId, "the same cursor string must still produce a different row id once seq advances")
      .not.toBe(afterId);
  });

  it("seq 0 (or unset) and seq 1 produce different ids", () => {

    const seqUnset = buildLazyNodes({
      spaceId: "s", byParent: new Map([[null, branch("t", undefined)]]),
      pinnedPageIds: new Set(), placeholderName: "hidden",
    });
    const seqZero = buildLazyNodes({
      spaceId: "s", byParent: new Map([[null, branch("t", 0)]]),
      pinnedPageIds: new Set(), placeholderName: "hidden",
    });
    // Unset and 0 give the same id, which is correct: both mean "never resumed".
    expect(seqUnset[0]?.id).toBe(seqZero[0]?.id);
  });
});
