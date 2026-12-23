import { describe, expect, it } from "vitest";
import { buildLazyNodes, PLACEHOLDERS_MORE_PREFIX, type BranchAnswer } from "./lazy-tree";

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

// A placeholder walk with budget left over renders a resumable `ph-more:` row carrying the server's
// continuation cursor, like `MORE_PREFIX`.
describe("a placeholder walk that has more to explore is a visible, resumable row", () => {
  it("renders a row for an unfinished placeholder walk, with the cursor in its id", () => {
    const root: BranchAnswer = {
      pages: [page("a")],
      nextCursor: null,
      placeholders: [{ token: "t1", under: null, parentToken: null, pages: [page("b")] }],
      placeholderCursor: "cursor-xyz",
    };

    const nodes = buildLazyNodes({
      spaceId: "space",
      byParent: new Map([[null, root]]),
      pinnedPageIds: new Set(),
      placeholderName: "Hidden",
    });

    // The id also carries `placeholderSeq` (0 when unset). See placeholder-resume.test.ts.
    expect(nodes.map((n) => n.id)).toEqual(["page:a", "ph:t1", `${PLACEHOLDERS_MORE_PREFIX}root:cursor-xyz:0`]);
    const row = nodes.find((n) => n.id.startsWith(PLACEHOLDERS_MORE_PREFIX));
    // Like MORE_PREFIX, the row has no label of its own.
    expect(row?.name, "a loader row has no static label").toBe("");
    expect(row?.children, "not usable like a page or a placeholder, nothing to expand").toEqual([]);
  });

  it("draws no row when nothing remains unexplored (cursor absent)", () => {
    const root: BranchAnswer = {
      pages: [page("a")],
      nextCursor: null,
      placeholders: [{ token: "t1", under: null, parentToken: null, pages: [page("b")] }],
    };

    const nodes = buildLazyNodes({
      spaceId: "space",
      byParent: new Map([[null, root]]),
      pinnedPageIds: new Set(),
      placeholderName: "Hidden",
    });

    expect(nodes.some((n) => n.id.startsWith(PLACEHOLDERS_MORE_PREFIX)), "an absent cursor must not draw the row either").toBe(false);
  });

  it("nests each branch's continuation row under its own child, never the root", () => {
    const root: BranchAnswer = { pages: [{ ...page("a"), hasChildren: true }], nextCursor: null };
    const child: BranchAnswer = {
      pages: [],
      nextCursor: null,
      placeholders: [{ token: "t2", under: "a", parentToken: null, pages: [page("c")] }],
      placeholderCursor: "cursor-child",
    };

    const nodes = buildLazyNodes({
      spaceId: "space",
      byParent: new Map([[null, root], ["a", child]]),
      pinnedPageIds: new Set(),
      placeholderName: "Hidden",
    });

    expect(nodes.map((n) => n.id), "the root's own row list carries no continuation row").toEqual(["page:a"]);
    const kids = nodes[0]!.children ?? [];
    // `:0` as above.
    expect(kids.map((n) => n.id), "the walk was resolving \"a\"'s branch, so the row sits there").toEqual(["ph:t2", `${PLACEHOLDERS_MORE_PREFIX}a:cursor-child:0`]);
  });

  it("a new cursor value makes a new row id, as MORE_PREFIX does", () => {
    // A fixed id would survive the append with its mount-once guard spent, so the next page would
    // never load. Each new cursor must give a fresh row.
    const first: BranchAnswer = { pages: [], nextCursor: null, placeholderCursor: "cursor-1" };
    const second: BranchAnswer = { pages: [], nextCursor: null, placeholderCursor: "cursor-2" };
    const idFor = (b: BranchAnswer) => buildLazyNodes({
      spaceId: "space", byParent: new Map([[null, b]]), pinnedPageIds: new Set(), placeholderName: "Hidden",
    }).find((n) => n.id.startsWith(PLACEHOLDERS_MORE_PREFIX))!.id;
    expect(idFor(first)).not.toBe(idFor(second));
  });
});
