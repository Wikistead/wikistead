import { describe, it, expect } from "vitest";
import { afterIdForMove, type BranchAnswer } from "./lazy-tree";

const page = (id: string, position: number) => ({
  id,
  spaceId: "space",
  title: id,
  parentId: null,
  position,
  published: false,
  hasUnpublishedChanges: false,
  private: false,
  frozen: null,
  taskDone: 0,
  taskTotal: 0,
  hasChildren: false,
});

const branch = (pages: ReturnType<typeof page>[], extra: Partial<BranchAnswer> = {}): BranchAnswer => ({
  pages, nextCursor: null, ...extra,
});

// Placeholder children have a null `parentId` but live only in `ph.pages`, so `afterIdForMove`, which
// reads a single branch's `pages` and `reachedWindow.pages`, never treats them as root siblings.
describe("a placeholder-child page is never counted as a root sibling", () => {
  it("skips a placeholder-child page when computing afterId among root pages", () => {
    // Root: a, b, c and one placeholder row holding a hidden child, rendered after the real rows.
    const b = branch([page("a", 0), page("b", 1), page("c", 2)], {
      placeholders: [{ token: "ph1", under: null, parentToken: null, pages: [page("hidden", 0.5)] }],
    });
    // Dropping "a" past everything (index 4) lands after "c", past "hidden".
    const afterId = afterIdForMove({ branch: b, parentPageId: null, movedId: "a", index: 4 });
    expect(afterId, "lands after the last real page; the placeholder's hidden child is never a candidate").toBe("c");
  });

  it("leaves a non-root parentId unaffected because the placeholder gate is per branch", () => {
    const b = branch([page("child1", 0), page("child2", 1)]);
    const afterId = afterIdForMove({ branch: b, parentPageId: "realParent", movedId: "child2", index: 1 });
    expect(afterId).toBe("child1");
  });
});

// The index arithmetic with no synthetic rows: root = [a, b, c].
describe("root drag-reorder without synthetic rows", () => {
  const root3 = branch([page("a", 0), page("b", 1), page("c", 2)]);

  it("dragging the top row to the bottom (index 3) lands after the last row", () => {
    const afterId = afterIdForMove({ branch: root3, parentPageId: null, movedId: "a", index: 3 });
    expect(afterId, "a dropped past c belongs after c, not thrown back to null/first").toBe("c");
  });

  it("dragging the top row between b and c (index 2) lands after b", () => {
    const afterId = afterIdForMove({ branch: root3, parentPageId: null, movedId: "a", index: 2 });
    expect(afterId, "a downward drag one slot short of the bottom must not overshoot to the last row").toBe("b");
  });

  it("dragging the bottom row between a and b (index 1) lands after a", () => {
    const afterId = afterIdForMove({ branch: root3, parentPageId: null, movedId: "c", index: 1 });
    expect(afterId).toBe("a");
  });
});

// A branch with a reached window renders real, synthetic, real. Drops into the second real group must
// map correctly.
describe("afterId in a branch with a reached window", () => {
  it("dropping between the two reached-window pages lands correctly, past a placeholder row", () => {
    // Render order: a, b, c · ph · d, e. Dropping "a" between "d" and "e" gives index 5
    // (react-arborist still counts the dragged row at its original slot).
    const b = branch([page("a", 0), page("b", 1), page("c", 2)], {
      placeholders: [{ token: "ph1", under: null, parentToken: null, pages: [page("hidden", 0.5)] }],
      reachedWindow: branch([page("d", 10), page("e", 11)]),
    });
    const afterId = afterIdForMove({ branch: b, parentPageId: null, movedId: "a", index: 5 });
    expect(afterId, "lands after d: the synthetic placeholder row must not be mistaken for a 4th real row").toBe("d");
  });

  it("a drop just after the synthetic block clamps to the end of the primary rows", () => {
    // Render order: a, b, c · ph-more · d, e. A drop between ph-more and "d" (index 4) clamps to
    // after the last primary page.
    const b = branch([page("a", 0), page("b", 1), page("c", 2)], {
      placeholderCursor: "ph-cursor-1",
      reachedWindow: branch([page("d", 10), page("e", 11)]),
    });
    const afterId = afterIdForMove({ branch: b, parentPageId: null, movedId: "a", index: 4 });
    expect(afterId, "clamps to after c, the last primary row, not into the reached window").toBe("c");
  });

  it("skips every synthetic row between the two real groups", () => {

    // Render order: a, b · ph-more, more · c, d. Dropping "a" between "c" and "d" gives index 5;
    // skipping only one synthetic row would land after "d".
    const b = branch([page("a", 0), page("b", 1)], {
      placeholderCursor: "ph-cursor-1", nextCursor: "cursor-1",
      reachedWindow: branch([page("c", 10), page("d", 11)]),
    });
    const afterId = afterIdForMove({ branch: b, parentPageId: null, movedId: "a", index: 5 });
    expect(afterId, "both synthetic rows must be skipped in one pass, not just the first").toBe("c");
  });
});
