// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import { markdownExtension } from "../markdown-config";
import { livePreview } from "./decorations";
import "../macros"; // register the callout (info/note/…) directive macros so :::info resolves

// j/k must not jump over a revealed :::info callout. Whole-line directive fences are hidden but not
// atomic, so the caret can step onto the fence line. Inline markers stay atomic.
const atomicCoversOffset = (doc: string, caret: number, offset: number): boolean => {
  const state = EditorState.create({ doc, selection: EditorSelection.cursor(caret), extensions: [markdownExtension(), livePreview] });
  const atomic = state.field(livePreview).atomic;
  let covered = false;
  atomic.between(0, doc.length, (from, to) => { if (from <= offset && to > offset) covered = true; });
  return covered;
};

describe("revealed callout fence lines are not atomic", () => {
  const DOC = ":::info\nx\n:::"; // line1 open fence, line2 body, line3 close fence

  it("does not make the closing fence atomic when the caret is in the body", () => {
    const bodyCaret = DOC.indexOf("x");
    const closeFence = DOC.lastIndexOf(":::");
    expect(atomicCoversOffset(DOC, bodyCaret, closeFence)).toBe(false);
  });

  it("does not make the opening fence atomic when the caret is in the body", () => {
    const bodyCaret = DOC.indexOf("x");
    const openFence = DOC.indexOf(":::info") + 1; // inside the open fence marker
    expect(atomicCoversOffset(DOC, bodyCaret, openFence)).toBe(false);
  });

  it("keeps inline markers atomic", () => {
    // caret on line 1, so the ** markers on line 2 are hidden and atomic
    const doc = "top line\n**b** here";
    const boldMark = doc.indexOf("**") + 1; // inside the opening ** on line 2
    expect(atomicCoversOffset(doc, 0, boldMark)).toBe(true);
  });
});
