// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { indentList, outdentList } from "./list-edit";

// Tab/Shift-Tab indent and outdent list items and do nothing outside a list.
function view(doc: string, caret: number): EditorView {
  const state = EditorState.create({ doc, selection: EditorSelection.cursor(caret) });
  return new EditorView({ state });
}

describe("list indent/outdent", () => {
  it("Tab indents a bullet list item by one level (2 spaces)", () => {
    const v = view("- item", 3); // caret inside the item
    expect(indentList(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("  - item");
  });

  it("Tab indents an ordered list item by its marker width so it nests", () => {
    const v = view("1. item", 4);
    expect(indentList(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("   1. item"); // width of `1. `
  });

  it("Tab returns false outside a list", () => {
    const v = view("just a paragraph", 5);
    expect(indentList(v)).toBe(false);
    expect(v.state.doc.toString()).toBe("just a paragraph");
  });

  it("Shift-Tab outdents an indented list item by one level", () => {
    const v = view("  - nested", 5);
    expect(outdentList(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("- nested");
  });

  it("Shift-Tab on a top-level item consumes the key and leaves the text unchanged", () => {
    const v = view("- top", 3);
    expect(outdentList(v)).toBe(true); // keeps focus in the editor
    expect(v.state.doc.toString()).toBe("- top");
  });

  it("Shift-Tab returns false outside a list (default Shift-Tab runs)", () => {
    const v = view("paragraph", 3);
    expect(outdentList(v)).toBe(false);
  });

  // Vim `o` list continuation is a vim remap (`o` → `A<CR>`) and is covered by e2e tests.

  it("indents every list line in a multi-line selection", () => {
    const v = view("- a\n- b\n- c", 0);
    v.dispatch({ selection: EditorSelection.range(0, 11) }); // whole doc
    expect(indentList(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("  - a\n  - b\n  - c");
  });
});
