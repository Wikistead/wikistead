// @vitest-environment happy-dom
// Footnotes in the editor: a reference `[^label]` renders as a superscript with its delimiters hidden
// until the caret reaches it, and a definition line gets a muted style. The numbered footnote section
// belongs to rendered output. The editor keeps definitions where they are written.
import { describe, it, expect } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import { markdownExtension } from "../markdown-config";
import { livePreview } from "./decorations";

// Caret on line 1, away from the refs and defs, so nothing is revealed.
function markClasses(doc: string): string[] {
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(0), // line 1 (the assertions use refs/defs on later lines)
    extensions: [markdownExtension(), livePreview],
  });
  const { decorations } = state.field(livePreview);
  const out: string[] = [];
  const cur = decorations.iter();
  while (cur.value) {
    const spec = cur.value.spec as { class?: string; attributes?: { class?: string } };
    const cls = spec.class ?? spec.attributes?.class;
    if (cls) out.push(cls);
    cur.next();
  }
  return out;
}

describe("footnote editor decorations", () => {
  it("styles a reference `[^1]` as a superscript run", () => {
    const classes = markClasses("intro\n\ntext with a note[^1] here\n\n[^1]: the body\n");
    expect(classes).toContain("cm-lp-footnote-ref");
  });

  it("gives the definition line a muted line style", () => {
    const classes = markClasses("intro\n\ntext[^1]\n\n[^1]: the body\n");
    expect(classes).toContain("cm-lp-footnote-def");
  });

  it("does not style a link or reference link as a footnote", () => {
    const classes = markClasses("see [text](https://example.com) and [ref][id]\n\n[id]: https://x.example\n");
    expect(classes).not.toContain("cm-lp-footnote-ref");
    expect(classes).not.toContain("cm-lp-footnote-def");
  });

  it("does not treat an empty `[^]` as a footnote reference", () => {
    const classes = markClasses("text [^] here\n");
    expect(classes).not.toContain("cm-lp-footnote-ref");
  });
});
