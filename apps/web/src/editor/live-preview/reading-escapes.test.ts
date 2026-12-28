// @vitest-environment happy-dom
// A backslash escape reads as the character it stands for. Only a surface somebody types into keeps it.
import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { renderMarkdownToHtml } from "@wikistead/macro-render";
import { markdownExtension } from "../markdown-config";
import { renderMarkdownToDom } from "../macros/md-render";
import { cellElToText, renderCellInline } from "../macros/table-cell-dom";
import { livePreview } from "./decorations";

function lines(doc: string, reading: boolean): string[] {
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [markdownExtension(), ...(reading ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []), livePreview] }),
    parent: document.body,
  });
  const out = Array.from(view.contentDOM.querySelectorAll(".cm-line")).map((l) => l.textContent ?? "");
  view.destroy();
  return out.slice(2);
}

describe("backslash escapes", () => {
  it("are hidden in the reading view and kept while editing", () => {
    const doc = "intro\n\na \\*b\\* 1\\. c\\\nd";
    expect(lines(doc, true)).toEqual(["a *b* 1. c", "d"]);
    expect(lines(doc, false).join("\n")).toBe("a \\*b\\* 1\\. c\\\nd");
  });

  it("are hidden in callouts and in the static render, but not in code", async () => {
    const doc = "a\\_b \\[x\\] \\<b\\> `c\\_d`";
    const el = document.createElement("div");
    el.append(renderMarkdownToDom(doc));
    expect(el.textContent).toBe("a_b [x] <b> c\\_d");
    expect((await renderMarkdownToHtml(doc)).value).toBe("<p>a_b [x] &lt;b&gt; <code>c\\_d</code></p>");
  });

  it("are hidden in a table cell that is read, and kept in one being edited", () => {
    const td = document.createElement("td");
    renderCellInline(td, "\\*a\\*");
    expect(td.textContent).toBe("*a*");
    renderCellInline(td, "\\*a\\*", true);
    expect(cellElToText(td)).toBe("\\*a\\*");
  });
});
