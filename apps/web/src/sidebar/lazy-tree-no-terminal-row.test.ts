import { describe, expect, it } from "vitest";
import { buildLazyNodes, mergeLoadMoreAppend, PAINT_LIMIT, type BranchAnswer } from "./lazy-tree";

const page = (id: string) => ({
  id,
  spaceId: "space",
  title: id,
  parentId: null,
  position: 0,
  published: false,
  hasUnpublishedChanges: false,
  private: false,
  frozen: null,
  taskDone: 0,
  taskTotal: 0,
  hasChildren: false,
});

const pages = (n: number) => Array.from({ length: n }, (_, i) => page(`p${i}`));

const build = (byParent: ReadonlyMap<string | null, BranchAnswer>) =>
  buildLazyNodes({ spaceId: "space", byParent, pinnedPageIds: new Set(), placeholderName: "Hidden" });

// A branch whose cursor ran out draws exactly its own pages, however many fetches it took.
describe("a branch with an exhausted cursor never grows an extra row", () => {
  it("a branch that fits in its first window draws only its real pages", () => {
    const root: BranchAnswer = { pages: pages(PAINT_LIMIT - 1), nextCursor: null };
    expect(build(new Map([[null, root]]))).toHaveLength(PAINT_LIMIT - 1);
  });

  it("a single fetch larger than PAINT_LIMIT draws only its real pages", () => {
    const root: BranchAnswer = { pages: pages(PAINT_LIMIT + 30), nextCursor: null };
    expect(build(new Map([[null, root]]))).toHaveLength(PAINT_LIMIT + 30);
  });

  it("a multi-fetch loadMore that exhausts the cursor draws only its real pages", () => {
    const have: BranchAnswer = { pages: pages(PAINT_LIMIT), nextCursor: "c2" };
    const fresh: BranchAnswer = { pages: pages(10), nextCursor: null };
    const merged = mergeLoadMoreAppend(have, fresh);

    expect(merged.pages).toHaveLength(PAINT_LIMIT + 10);
    expect(build(new Map([[null, merged]]))).toHaveLength(PAINT_LIMIT + 10);
  });

  it("nests a child branch the same way, with no extra row under the child either", () => {
    const root: BranchAnswer = { pages: [{ ...page("a"), hasChildren: true }], nextCursor: null };
    const child: BranchAnswer = { pages: pages(PAINT_LIMIT + 1), nextCursor: null };

    const nodes = build(new Map([[null, root], ["a", child]]));

    expect(nodes.map((n) => n.id)).toEqual(["page:a"]);
    expect(nodes[0]!.children).toHaveLength(PAINT_LIMIT + 1);
  });

  it("still draws the more row while a cursor remains", () => {
    const root: BranchAnswer = { pages: pages(PAINT_LIMIT + 1), nextCursor: "c2" };
    const nodes = build(new Map([[null, root]]));
    expect(nodes).toHaveLength(PAINT_LIMIT + 2); // pages + the more: row
    expect(nodes.at(-1)?.id).toBe("more:root:c2");
  });
});
