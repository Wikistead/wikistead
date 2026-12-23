// The guest tree places a page whose parent the guest cannot view under an anchor, not among the root
// pages. Checks the tree structure the component renders from.
import { describe, it, expect } from "vitest";
import { buildTree, type TreeNode, type GuestPlaceholder } from "./GuestSidebar";
import type { Page } from "../data/queries";

const page = (id: string, parentId: string | null, position = 0): Page =>
  ({ id, spaceId: "s", parentId, title: id, position }) as Page;

/** The row titles of one level, in draw order. Anchors report as "(anchor)". */
const level = (nodes: TreeNode[]) => nodes.map((n) => (n.placeholder ? "(anchor)" : n.title));
const find = (nodes: TreeNode[], title: string): TreeNode | undefined => {
  for (const n of nodes) {
    if (!n.placeholder && n.title === title) return n;
    const deep = find(n.children, title);
    if (deep) return deep;
  }
  return undefined;
};

describe("a page behind an invisible parent keeps its depth", () => {
  it("places a page under its anchor, not among the roots", () => {
    const surfaced = { ...page("surfaced", null, 0), title: "surfaced" };
    const anchor: GuestPlaceholder = { token: "t1", under: null, parentToken: null, pages: [surfaced] };
    const tree = buildTree([page("rootA", null, 0), page("rootB", null, 1)], [anchor]);

    expect(level(tree), "the anchor draws last on its level, like the member tree").toEqual(["rootA", "rootB", "(anchor)"]);
    expect(level(tree[2]!.children)).toEqual(["surfaced"]);
    // Not also a top-level row.
    expect(tree.filter((n) => !n.placeholder).map((n) => n.title)).not.toContain("surfaced");
  });

  it("keeps the anchored page's own children under it", () => {
    const surfaced = page("surfaced", null);
    const anchor: GuestPlaceholder = { token: "t1", under: null, parentToken: null, pages: [surfaced] };
    // The child has a visible parent, so it is an ordinary row nested under it.
    const tree = buildTree([page("child", "surfaced")], [anchor]);
    expect(level(tree)).toEqual(["(anchor)"]);
    expect(level(find(tree, "surfaced")!.children)).toEqual(["child"]);
  });

  it("places an anchor under a visible page", () => {
    const anchor: GuestPlaceholder = { token: "t1", under: "rootA", parentToken: null, pages: [page("deep", null)] };
    const tree = buildTree([page("rootA", null, 0), page("rootB", null, 1)], [anchor]);
    expect(level(tree)).toEqual(["rootA", "rootB"]);
    expect(level(tree[0]!.children)).toEqual(["(anchor)"]);
    expect(level(tree[0]!.children[0]!.children)).toEqual(["deep"]);
  });

  it("nests anchors for two hidden levels", () => {
    const outer: GuestPlaceholder = { token: "t1", under: null, parentToken: null, pages: [] };
    const inner: GuestPlaceholder = { token: "t2", under: null, parentToken: "t1", pages: [page("deep", null)] };
    const tree = buildTree([], [outer, inner]);
    expect(level(tree)).toEqual(["(anchor)"]);
    expect(level(tree[0]!.children)).toEqual(["(anchor)"]);
    expect(level(tree[0]!.children[0]!.children)).toEqual(["deep"]);
  });

  it("still shows a page whose parent is missing and not anchored", () => {
    const tree = buildTree([page("orphan", "someone-invisible")], []);
    expect(level(tree)).toEqual(["orphan"]);
  });

  it("keeps sibling order and puts anchors after the pages of their level", () => {
    const anchor: GuestPlaceholder = { token: "t1", under: null, parentToken: null, pages: [page("surfaced", null)] };
    const tree = buildTree([page("second", null, 5), page("first", null, 1)], [anchor]);
    expect(level(tree)).toEqual(["first", "second", "(anchor)"]);
  });
});
