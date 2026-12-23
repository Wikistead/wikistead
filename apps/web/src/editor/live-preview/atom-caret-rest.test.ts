import { describe, it, expect } from "vitest";
import { atomCaretRest } from "./decorations";

// An empty caret may only rest on a collapsed atom at its first offset, the start of its last line,
// or its end. Anywhere else is hidden source (a search match inside a :::table's HTML, an Excalidraw scene,
// an embed URL), and the next normal-mode `x` would edit characters nobody can see.
//
// Model doc: "top\n" (0-3) then an atom over offsets 4..40 whose last line starts at 37 (`:::` at 37-39,
// `to` = 40 is that line's end), then "bot".
const atom = { from: 4, to: 40 };
const lineStartOf = (p: number) => (p >= 37 && p <= 40 ? 37 : p >= 4 && p < 37 ? 4 : 0);

describe("atomCaretRest", () => {
  it("snaps a head inside the hidden source to the atom's first offset", () => {
    expect(atomCaretRest([atom], 20, lineStartOf)).toBe(4);
    expect(atomCaretRest([atom], 5, lineStartOf)).toBe(4);
    expect(atomCaretRest([atom], 39, lineStartOf)).toBe(4); // inside the last line, past its start
  });

  it("leaves the three rests alone", () => {
    expect(atomCaretRest([atom], 4, lineStartOf)).toBeNull(); // from (j lands here)
    expect(atomCaretRest([atom], 37, lineStartOf)).toBeNull(); // last-line start (k lands here)
    expect(atomCaretRest([atom], 40, lineStartOf)).toBeNull(); // to
  });

  it("leaves a head outside every atom alone", () => {
    expect(atomCaretRest([atom], 2, lineStartOf)).toBeNull();
    expect(atomCaretRest([atom], 41, lineStartOf)).toBeNull();
    expect(atomCaretRest([], 20, lineStartOf)).toBeNull();
  });

  it("picks the atom that contains the head when there are several", () => {
    const second = { from: 50, to: 60 };
    const ls = (p: number) => (p >= 50 ? (p >= 57 ? 57 : 50) : lineStartOf(p));
    expect(atomCaretRest([atom, second], 53, ls)).toBe(50);
    expect(atomCaretRest([atom, second], 45, ls)).toBeNull(); // the gap between them
  });
});
