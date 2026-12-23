// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { markdownExtension } from "../markdown-config";
import { toggleBold, toggleItalic, toggleStrikethrough, toggleHighlight, toggleInlineCode } from "./commands";

// Inline formats toggle against the syntax tree: a formatted selection is unwrapped, a mixed one is
// unified (a second press removes), and a sub-range of a span is split.

function viewOf(doc: string, from: number, to: number): EditorView {
  const state = EditorState.create({
    doc,
    selection: EditorSelection.range(from, to),
    extensions: [markdownExtension()],
  });
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({ state, parent });
}
const runOn = (doc: string, sel: [number, number], cmd: (v: EditorView) => void): string => {
  const view = viewOf(doc, sel[0], sel[1]);
  cmd(view);
  const out = view.state.doc.toString();
  view.destroy();
  return out;
};

describe("inline-format toggle", () => {
  it("applies to an unformatted selection", () => {
    expect(runOn("hello world", [0, 5], toggleBold)).toBe("**hello** world");
  });

  it("removes the wrap from a fully formatted selection", () => {
    // "**hello** world": content "hello" = [2,7]
    expect(runOn("**hello** world", [2, 7], toggleBold)).toBe("hello world");
  });

  it("removes the wrap when the selection includes the delimiters", () => {
    expect(runOn("**hello** world", [0, 9], toggleBold)).toBe("hello world");
  });

  it("splits a span when a sub-range is selected", () => {
    // "**abcdef**": select "cd" = [4,6] → **ab**cd**ef**
    expect(runOn("**abcdef**", [4, 6], toggleBold)).toBe("**ab**cd**ef**");
  });

  it("moves the opening delimiter for a sub-range at the start", () => {
    // select "ab" = [2,4] → ab**cdef**
    expect(runOn("**abcdef**", [2, 4], toggleBold)).toBe("ab**cdef**");
  });

  it("moves the closing delimiter for a sub-range at the end", () => {
    // select "ef" = [6,8] → **abcd**ef
    expect(runOn("**abcdef**", [6, 8], toggleBold)).toBe("**abcd**ef");
  });

  it("unifies a mixed selection, then removes on a second press", () => {
    // "a **b** c": select all [0,9] → one span, no nested/broken fragments
    const once = runOn("a **b** c", [0, 9], toggleBold);
    expect(once).toBe("**a b c**");
    const twice = runOn(once, [2, 7], toggleBold); // content "a b c" = [2,7]
    expect(twice).toBe("a b c");
  });

  it("absorbs an overlapped span into one span", () => {
    // "**abcd** ef": select from inside the bold to the end ("cd** ef" content-wise) = [6, 11]
    expect(runOn("**abcd** ef", [6, 11], toggleBold)).toBe("**abcd ef**");
  });

  it("italic toggles independently of bold (nested marks preserved)", () => {
    // italic applies inside the bold without touching **
    expect(runOn("**hello**", [2, 7], toggleItalic)).toBe("***hello***");
    // and removing italic from ***hello*** keeps the bold
    expect(runOn("***hello***", [3, 8], toggleItalic)).toBe("**hello**");
  });

  it("strikethrough toggles", () => {
    expect(runOn("~~gone~~", [2, 6], toggleStrikethrough)).toBe("gone");
    expect(runOn("keep", [0, 4], toggleStrikethrough)).toBe("~~keep~~");
  });

  it("highlight toggles", () => {
    expect(runOn("==lit==", [2, 5], toggleHighlight)).toBe("lit"); // unwrap
    expect(runOn("mark", [0, 4], toggleHighlight)).toBe("==mark=="); // wrap
  });

  it("inline code toggles", () => {
    expect(runOn("`x`", [1, 2], toggleInlineCode)).toBe("x");
    expect(runOn("x", [0, 1], toggleInlineCode)).toBe("`x`");
  });

  it("empty selection still inserts the pair with the caret between", () => {
    const view = viewOf("ab", 1, 1);
    toggleBold(view);
    expect(view.state.doc.toString()).toBe("a****b");
    expect(view.state.selection.main.head).toBe(3); // between the pair
    view.destroy();
  });
});
