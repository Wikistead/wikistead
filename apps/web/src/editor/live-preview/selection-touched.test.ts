// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { selectionTouched, selectionEverTouched } from "./decorations";

// The default caret at 0 on mount does not count as chosen. Otherwise a slot island would open with
// its first macro's raw source revealed. Any explicit selection or doc change counts.
describe("selectionTouched", () => {
  it("treats a fresh state with the default selection as untouched", () => {
    const s = EditorState.create({ doc: "```mermaid\nx\n```", extensions: [selectionTouched] });
    expect(selectionEverTouched(s)).toBe(false);
  });

  it("counts an explicit caret at create time as chosen", () => {
    const s = EditorState.create({ doc: "hello world", selection: { anchor: 3 }, extensions: [selectionTouched] });
    expect(selectionEverTouched(s)).toBe(true);
  });

  it("stays touched after a dispatched selection", () => {
    const s0 = EditorState.create({ doc: "hello", extensions: [selectionTouched] });
    const s1 = s0.update({ selection: { anchor: 2 } }).state;
    expect(selectionEverTouched(s1)).toBe(true);
    const s2 = s1.update({}).state; // an empty transaction does not reset it
    expect(selectionEverTouched(s2)).toBe(true);
  });

  it("counts a doc change as touched", () => {
    const s0 = EditorState.create({ doc: "", extensions: [selectionTouched] });
    const s1 = s0.update({ changes: { from: 0, insert: "```mermaid\nx\n```" } }).state;
    expect(selectionEverTouched(s1)).toBe(true);
  });

  it("treats a state without the field as touched", () => {
    const s = EditorState.create({ doc: "x" });
    expect(selectionEverTouched(s)).toBe(true);
  });
});
