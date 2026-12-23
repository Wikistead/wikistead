// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { markdownExtension } from "../markdown-config";
import { displayMode } from "./decorations";
import { macroEdit, setMacroRenderActive } from "./macro-edit";
import { linkCopyRange } from "./paste-linkify";

// CodeMirror copies a raw doc slice, so a selection through a link's hidden markers would copy a
// fragment like `hoge](`. linkCopyRange expands the copy to whole links, but only while the markers are
// hidden: in live mode touching a link reveals its source, so the plain slice is already right.
// wysiwyg mode never reveals, so it stands in for "hidden" here.
const stateOf = (doc: string, extra: readonly (ReturnType<typeof displayMode.of>)[] = []) =>
  EditorState.create({ doc, extensions: [markdownExtension(), ...extra] });
const wysiwyg = (doc: string) => stateOf(doc, [displayMode.of("wysiwyg")]);

describe("linkCopyRange in wysiwyg mode", () => {
  it("expands a selection that cuts through a link to the full link source", () => {
    const s = wysiwyg("x [hoge](https://ex.test/pq) y");
    // select "hoge" (offsets 3..7), inside the link text
    const r = linkCopyRange(s, 3, 7);
    expect(r).not.toBeNull();
    expect(r!.plain).toBe("[hoge](https://ex.test/pq)"); // whole link (never `hoge](`)
  });

  it("selecting the whole line keeps the complete link", () => {
    const s = wysiwyg("x [hoge](https://ex.test/pq) y");
    const r = linkCopyRange(s, 0, s.doc.length);
    expect(r!.plain).toBe("x [hoge](https://ex.test/pq) y");
  });

  it("emits <a> HTML for a single-link selection", () => {
    const s = wysiwyg("[docs](https://ex.test/d)");
    const r = linkCopyRange(s, 0, s.doc.length);
    expect(r!.html).toBe('<a href="https://ex.test/d">docs</a>');
  });

  it("emits no HTML for a dangerous-scheme link", () => {
    const s = wysiwyg("[x](javascript:alert(1))");
    const r = linkCopyRange(s, 0, s.doc.length);
    expect(r).not.toBeNull(); // still expands the plain source
    expect(r!.html).toBeUndefined(); // but no <a> for a dangerous scheme
  });

  it("returns null when the selection touches no link (CM copies normally)", () => {
    const s = wysiwyg("just some plain text");
    expect(linkCopyRange(s, 0, 9)).toBeNull();
  });
});

// In live mode a touched link shows its raw source, so linkCopyRange returns null and the default
// copy applies.
describe("linkCopyRange in live mode", () => {
  it("does not widen a selection inside a link's URL", () => {
    const s = stateOf("x [hoge](https://ex.test/pq) y");
    // "ex.test" inside the URL, offsets 17..24
    expect(s.sliceDoc(17, 24)).toBe("ex.test");
    expect(linkCopyRange(s, 17, 24)).toBeNull();
  });

  it("does not widen a selection of just the link label", () => {
    const s = stateOf("x [hoge](https://ex.test/pq) y");
    expect(s.sliceDoc(3, 7)).toBe("hoge");
    expect(linkCopyRange(s, 3, 7)).toBeNull();
  });

  it("returns null when the whole link is selected", () => {
    const s = stateOf("[docs](https://ex.test/d)");
    expect(linkCopyRange(s, 0, s.doc.length)).toBeNull();
  });

  it("returns null when the selection touches no link", () => {
    const s = stateOf("just some plain text");
    expect(linkCopyRange(s, 0, 9)).toBeNull();
  });
});

// Markers are revealed per line, so a link whose label spans a soft line break can be half revealed.
// The check uses the lines the selection touches, so a link starting elsewhere still counts.
describe("link label spanning a line break", () => {
  it("does not widen a selection inside the URL on the revealed second line", () => {
    const s = stateOf("x [ho\nge](https://ex.test/pq) y");
    const from = s.doc.toString().indexOf("ex.test");
    const to = from + "ex.test".length;
    // the two-line label is one Link node starting on the first line
    expect(s.doc.lineAt(from).text).toBe("ge](https://ex.test/pq) y");
    expect(linkCopyRange(s, from, to)).toBeNull();
  });
});

// Like hideMarker, linkCopyRange treats a block entered with Ctrl+Enter as revealed.
describe("explicit entry (Ctrl+Enter)", () => {
  it("does not widen a link inside an explicitly entered range in wysiwyg mode", () => {
    const s0 = EditorState.create({
      doc: "[hoge](https://ex.test/pq)",
      extensions: [markdownExtension(), displayMode.of("wysiwyg"), macroEdit],
    });
    const s = s0.update({ effects: setMacroRenderActive.of({ from: 0, to: s0.doc.length, raw: true }) }).state;
    expect(linkCopyRange(s, 3, 7)).toBeNull();
  });
});
