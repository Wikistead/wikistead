// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { taskStatePosAt } from "./decorations";

// taskStatePosAt maps a task ordinal to its state character in a given text. Checkboxes on the
// published view report an ordinal, which is re-resolved against the draft since byte offsets may
// have shifted.
describe("taskStatePosAt re-resolves a task ordinal in the target text", () => {
  it("returns the state-char offset for each ordinal", () => {
    const doc = "- [ ] a\n- [x] b";
    // "- [ ] a": '-'=0 ' '=1 '['=2 ' '=3 ']'=4 → state char at 3
    expect(taskStatePosAt(doc, 0)).toBe(3);
    expect(doc[taskStatePosAt(doc, 0)]).toBe(" ");
    // "- [x] b" starts at 8: '['=10, state at 11
    expect(taskStatePosAt(doc, 1)).toBe(11);
    expect(doc[taskStatePosAt(doc, 1)]).toBe("x");
  });

  it("returns -1 for an out-of-range ordinal (no index-th task)", () => {
    expect(taskStatePosAt("- [ ] a\n- [x] b", 2)).toBe(-1);
    expect(taskStatePosAt("no tasks here", 0)).toBe(-1);
  });

  it("finds the same task after prose is inserted ahead of it", () => {
    const published = "done\n- [ ] a\n- [ ] b";
    const draftDirty = "PREPEND" + published;
    for (const index of [0, 1]) {
      const pubPos = taskStatePosAt(published, index);
      const draftPos = taskStatePosAt(draftDirty, index);
      expect(draftPos).toBe(pubPos + 7);
      expect(draftDirty[draftPos]).toBe(" ");
    }
  });

  it("skips non-task '[ ]' that is not a list marker (matches the server TASK_MARKER)", () => {
    const doc = "text [ ] not a task\n- [ ] real";
    expect(taskStatePosAt(doc, 0)).toBe(doc.indexOf("- [ ] real") + 3);
    expect(doc[taskStatePosAt(doc, 0)]).toBe(" ");
    expect(taskStatePosAt(doc, 1)).toBe(-1);
  });
});
