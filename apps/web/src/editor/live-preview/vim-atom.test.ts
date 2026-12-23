import { describe, it, expect } from "vitest";
import { atomBlockAtCaret, atomOpenLineTarget } from "./vim-atom";

// o/O on an atom open a new line after/before the whole atom, never inside it.
describe("atomOpenLineTarget (o/O on an atom)", () => {
  // atom spans [10,30]; its first line is [8,15], its last line is [25,33].
  const lineAt = (p: number) => (p === 30 ? { from: 25, to: 33 } : p === 10 ? { from: 8, to: 15 } : { from: p, to: p });
  it("o opens a line below the whole atom", () => {
    expect(atomOpenLineTarget({ from: 10, to: 30 }, "o", lineAt)).toEqual({ insertAt: 33, caret: 34 });
  });
  it("O opens a line above the whole atom", () => {
    expect(atomOpenLineTarget({ from: 10, to: 30 }, "O", lineAt)).toEqual({ insertAt: 8, caret: 8 });
  });
});

// yy/dd act on the whole atom from any of its lines, including the last one (entered from below).
// The atom models a 3-line `:::table` directive:
//   :::table        ← line 1 (from)
//   | a | b |       ← line 2 (middle)
//   :::             ← line 3 (to is the last char of this line)
const atom = { from: 10, to: 30 }; // an atom spanning offsets 10..30 (multi-line in the doc)

describe("atomBlockAtCaret (entry-direction independence)", () => {
  it("matches with the caret on the atom's first line", () => {
    expect(atomBlockAtCaret([atom], atom.from)).toEqual(atom);
  });

  it("matches with the caret on the atom's last line", () => {
    expect(atomBlockAtCaret([atom], atom.to)).toEqual(atom);
    expect(atomBlockAtCaret([atom], atom.to - 1)).toEqual(atom); // anywhere on the last line
  });

  it("matches with the caret on a middle line", () => {
    expect(atomBlockAtCaret([atom], 20)).toEqual(atom);
  });

  it("does not match a caret before the atom", () => {
    expect(atomBlockAtCaret([atom], atom.from - 1)).toBeNull();
  });

  it("does not match a caret after the atom", () => {
    expect(atomBlockAtCaret([atom], atom.to + 1)).toBeNull();
  });

  it("picks the atom containing the caret when there are several", () => {
    const a = { from: 0, to: 5 };
    const b = { from: 12, to: 40 };
    expect(atomBlockAtCaret([a, b], 25)).toEqual(b);
    expect(atomBlockAtCaret([a, b], 3)).toEqual(a);
    expect(atomBlockAtCaret([a, b], 8)).toBeNull(); // the gap between two atoms (a normal line)
  });

  it("returns null when there are no atoms (or the field is absent)", () => {
    expect(atomBlockAtCaret([], 10)).toBeNull();
    expect(atomBlockAtCaret(undefined, 10)).toBeNull();
  });
});
