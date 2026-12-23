// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import type { WidgetType } from "@codemirror/view";
import { markdownExtension } from "../markdown-config";
import "../macros";
import { livePreview } from "./decorations";

// Estimated heights for block widgets CodeMirror has not drawn yet. Returning -1 ("one line") makes
// pages with many tables jump while scrolling. Real-DOM coverage is in scroll-stability.spec.ts.
function estimates(doc: string): number[] {
  const state = EditorState.create({ doc, extensions: [markdownExtension(), livePreview, EditorState.readOnly.of(true)] });
  const out: number[] = [];
  state.field(livePreview).decorations.between(0, doc.length, (_f, _t, deco) => {
    const spec = deco.spec as { widget?: WidgetType; block?: boolean };
    if (spec.block && spec.widget) out.push(spec.widget.estimatedHeight);
  });
  return out;
}

const pipe = (rows: number) => ["| A | B |", "| --- | --- |", ...Array.from({ length: rows }, (_, i) => `| a${i} | b |`)].join("\n");
const html = (rows: number) => `:::table\n<table>${"<tr><td>a</td></tr>".repeat(rows)}</table>\n:::`;

describe("estimated heights of undrawn block widgets", () => {
  it("counts a pipe table's rows, including the header but not the separator", () => {
    expect(estimates(`${pipe(9)}\n\ntext`)).toEqual([298]);
  });

  it("counts a :::table's rows", () => {
    expect(estimates(`${html(10)}\n\ntext`)).toEqual([298]);
  });

  it("grows a callout's estimate with its title and text", () => {
    const [short] = estimates(":::warning\nshort\n:::\n\ntext");
    const [titled] = estimates(":::warning[Careful]\nshort\n:::\n\ntext");
    const [long] = estimates(`:::warning[Careful]\n${"word ".repeat(40)}\n:::\n\ntext`);
    expect(short).toBeGreaterThan(24);
    expect(titled! - short!).toBeCloseTo(24);
    expect(long! - titled!).toBeCloseTo(48);
  });
});
