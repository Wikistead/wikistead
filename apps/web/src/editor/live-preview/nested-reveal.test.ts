import { describe, it, expect } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import { markdownExtension } from "../markdown-config";
import { caretInNestedMacro } from "./decorations";
import "../macros"; // registers columns and callouts

// caretInNestedMacro decides whether a layout container reveals its whole block raw (caret on its own
// structure) or renders a frame so only the innermost nested macro reveals. The container uses more
// colons than the child so the parser nests them.
const at = (doc: string, needle: string, sel: number) =>
  EditorState.create({ doc, selection: EditorSelection.cursor(doc.indexOf(needle) + sel), extensions: [markdownExtension()] });

// a columns container (5 colons) with a nested warning callout (3 colons) inside it
const NESTED = ":::::columns\n:::warning\ndeep body\n:::\n:::::";

describe("caretInNestedMacro (innermost-wins reveal decision)", () => {
  it("is true when the caret is inside a macro nested in the container", () => {
    const s = at(NESTED, "deep body", 2);
    expect(caretInNestedMacro(s, 0, s.doc.length)).toBe(true);
  });

  it("is false when the caret is on the container's own structure", () => {
    // caret on the `:::::columns` opening line: the innermost registered macro is the container
    const s = at(NESTED, ":::::columns", 3);
    expect(caretInNestedMacro(s, 0, s.doc.length)).toBe(false);
  });

  it("is false when the caret is outside the container", () => {
    const doc = NESTED + "\n\nafter the block";
    const s = at(doc, "after the block", 3);
    // container range is just the block (lines before the trailing prose)
    const blockTo = doc.indexOf("\n\nafter");
    expect(caretInNestedMacro(s, 0, blockTo)).toBe(false);
  });

  it("is false for a lone callout with no container", () => {
    const doc = ":::warning\njust a note\n:::";
    const s = at(doc, "just a note", 2);
    // the innermost macro is the callout itself, starting at `from`, so it is not nested
    expect(caretInNestedMacro(s, 0, s.doc.length)).toBe(false);
  });
});
