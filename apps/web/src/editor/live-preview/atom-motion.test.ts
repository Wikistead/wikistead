import { describe, it, expect } from "vitest";
import { atomMotionTarget, motionAtomsForCaret } from "./decorations";

// j/k around atoms moves one line, the same in both directions, and never skips a line, including
// atoms at the start or end of the doc where CodeMirror lands inside the atom.
const atom = (first: number, last: number) => ({ first, last });

describe("atomMotionTarget (atom vertical motion)", () => {
  it("lands on the first line of an atom at EOF when moving down", () => {
    // lines 5-6 are a fence at EOF; j from line 4 lands inside it on 6, which must map to 5
    expect(atomMotionTarget(4, 6, 1, [atom(5, 6)], 6)).toBe(5);
  });
  it("lands on the last line of an atom at BOF when moving up", () => {
    expect(atomMotionTarget(3, 1, -1, [atom(1, 2)], 6)).toBe(2);
  });

  it("maps an overshoot past an atom going down to its first line", () => {
    expect(atomMotionTarget(2, 4, 1, [atom(3, 3)], 6)).toBe(3);
  });
  it("maps an overshoot past an atom going up to its last line", () => {
    expect(atomMotionTarget(4, 2, -1, [atom(3, 3)], 6)).toBe(3);
  });

  it("steps off an atom by one line", () => {
    expect(atomMotionTarget(3, 4, 1, [atom(3, 3)], 6)).toBe(4);
    expect(atomMotionTarget(3, 2, -1, [atom(3, 3)], 6)).toBe(2);
  });
  it("returns null on an atom at EOF with nowhere to go", () => {
    expect(atomMotionTarget(6, 6, 1, [atom(5, 6)], 6)).toBeNull();
  });

  it("enters an atom at its near edge in both directions", () => {
    const a = [atom(3, 4)];
    expect(atomMotionTarget(2, 3, 1, a, 8)).toBe(3);  // from above → first
    expect(atomMotionTarget(5, 4, -1, a, 8)).toBe(4); // from below → last
  });

  it("clamps a move that crosses a tall atom to the adjacent line", () => {
    expect(atomMotionTarget(2, 6, 1, [atom(3, 4)], 8)).toBe(3); // crossed [3,4] from 2 to 6
  });

  it("returns null when no atom is involved", () => {
    expect(atomMotionTarget(1, 2, 1, [atom(5, 6)], 6)).toBeNull();
  });
});

// A block whose source is revealed (caret inside) moves line by line, so it is not a motion atom.
// Collapsed atoms stay, which keeps j/k from jumping across the fences of a block being edited.
describe("motionAtomsForCaret", () => {
  const block = (from: number, to: number) => ({ from, to });
  const id = (p: number) => p; // identity line map: one line per offset

  it("drops a block when the caret is on an interior line", () => {
    // block spans lines 4..20, so line 10 is interior
    expect(motionAtomsForCaret([block(4, 20)], 10, id)).toEqual([]);
  });

  it("keeps a block when the caret is on its first line", () => {
    expect(motionAtomsForCaret([block(4, 20)], 4, id)).toEqual([block(4, 20)]);
  });

  it("keeps a block when the caret is on its last line", () => {
    expect(motionAtomsForCaret([block(4, 20)], 20, id)).toEqual([block(4, 20)]);
  });

  it("keeps a block the caret is outside of", () => {
    expect(motionAtomsForCaret([block(4, 20)], 30, id)).toEqual([block(4, 20)]);
  });

  it("filters only the entered block, keeping the others (mixed set)", () => {
    const bs = [block(0, 5), block(10, 30), block(40, 45)];
    // caret inside the middle block: only that one drops
    expect(motionAtomsForCaret(bs, 20, id)).toEqual([block(0, 5), block(40, 45)]);
  });

  it("keeps an atom when the caret is at the start of its last line", () => {
    // Offset 16 starts the last of three lines: inside [4,20] by offset, but on the edge by line.
    const lineNo = (p: number) => (p < 8 ? 1 : p < 16 ? 2 : 3);
    expect(motionAtomsForCaret([block(4, 20)], 16, lineNo)).toEqual([block(4, 20)]); // kept
    // an interior line (offset 10) still drops
    expect(motionAtomsForCaret([block(4, 20)], 10, lineNo)).toEqual([]);
  });
});
