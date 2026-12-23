// Per-mode syntax-reveal decision shared by inline/block reveal and math. Source always shows raw
// markers, WYSIWYG never does, live shows them under the caret, and read-only never does.
import { describe, it, expect } from "vitest";
import { syntaxRevealsAt } from "./decorations";

describe("syntaxRevealsAt", () => {
  it("never reveals when read-only, in any mode", () => {
    for (const m of ["live", "source", "reading", "wysiwyg"] as const) {
      expect(syntaxRevealsAt(m, true, true)).toBe(false);
      expect(syntaxRevealsAt(m, true, false)).toBe(false);
    }
  });

  it("always reveals in source mode, regardless of the caret", () => {
    expect(syntaxRevealsAt("source", false, false)).toBe(true);
    expect(syntaxRevealsAt("source", false, true)).toBe(true);
  });

  it("never reveals in wysiwyg mode, even under the caret", () => {
    expect(syntaxRevealsAt("wysiwyg", false, true)).toBe(false);
    expect(syntaxRevealsAt("wysiwyg", false, false)).toBe(false);
  });

  it("reveals in live mode only where the caret overlaps the marker", () => {
    expect(syntaxRevealsAt("live", false, true)).toBe(true); // caret on the marker → raw
    expect(syntaxRevealsAt("live", false, false)).toBe(false); // elsewhere → rendered
  });

  it("source and wysiwyg are opposites at the same caret position", () => {
    expect(syntaxRevealsAt("source", false, false)).toBe(true);
    expect(syntaxRevealsAt("wysiwyg", false, false)).toBe(false);
  });
});
