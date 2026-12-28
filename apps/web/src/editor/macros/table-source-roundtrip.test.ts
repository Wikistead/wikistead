// @vitest-environment happy-dom
// The table editor rewrites the whole block on every commit. One edited cell must leave the other cells,
// the columns' align and the table itself as they were, or the table must not open in the editor.
import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { markdown } from "@codemirror/lang-markdown";
import { Table } from "@lezer/markdown";
import { parseTableSource, tableSourceEditable, toHtml, insertRowAt, insertColAt, deleteColAt, mergeRect, unmergeAt, type Grid } from "./table-model";
import { tableTier } from "./table";
import { tableBlockAt } from "./fence";
import { asMacroSource } from "./registry";
import { applyTier } from "../live-preview/macro-edit";
import { setTableAlign } from "../live-preview/decorations";
import { directiveExtension } from "./directive-parser";
import "./index";

// What the editor does on a commit.
const commit = (src: string, edit: (g: Grid) => Grid | void): string => {
  const g = parseTableSource(src);
  return applyTier(tableTier, asMacroSource(`:::table\n${toHtml(edit(g) ?? g)}\n:::`));
};
const setLast = (text: string) => (g: Grid) => { const row = g[g.length - 1]!; row[row.length - 1]!.text = text; };

describe("one edited cell leaves the rest of a pipe table alone", () => {
  it.each([
    ["an escaped pipe", "| op | m |\n| --- | --- |\n| a \\| b | or |\n| x | y |", "| op | m |\n| --- | --- |\n| a \\| b | or |\n| x | z |"],
    ["a pipe in a code span", "| op | m |\n| --- | --- |\n| `a \\| b` | y |", "| op | m |\n| --- | --- |\n| `a \\| b` | z |"],
    ["align", "| a | b | c | d |\n| :--- | ---: | :---: | --- |\n| 1 | 2 | 3 | y |", "| a | b | c | d |\n| :--- | ---: | :---: | --- |\n| 1 | 2 | 3 | z |"],
    ["no outer pipes", "item | price\n--- | ---:\nx | y", "| item | price |\n| --- | ---: |\n| x | z |"],
    ["no leading pipes", "item | price |\n--- | --- |\nx | y |", "| item | price |\n| --- | --- |\n| x | z |"],
    ["HTML written as text", "| <b>x</b> | &nbsp; |\n| --- | --- |\n| 1 | y |", "| <b>x</b> | &nbsp; |\n| --- | --- |\n| 1 | z |"],
  ])("keeps %s", (_name, src, want) => {
    expect(tableSourceEditable(src)).toBe(true);
    expect(commit(src, setLast("z"))).toBe(want);
  });

  it("escapes a typed pipe instead of adding a column", () => {
    const out = commit("| a | b |\n| --- | --- |\n| x | y |", setLast("a|b"));
    expect(out).toBe("| a | b |\n| --- | --- |\n| x | a\\|b |");
    expect(parseTableSource(out)[1]!.map((c) => c!.text)).toEqual(["x", "a|b"]);
  });

  const ALIGNED = "| a | b |\n| ---: | :---: |\n| 1 | 2 |";
  it("keeps align through row, column and merge operations", () => {
    expect(commit(ALIGNED, (g) => insertRowAt(g, 2))).toBe(`${ALIGNED}\n|  |  |`);
    expect(commit(ALIGNED, (g) => insertColAt(g, 1))).toBe("| a |  | b |\n| ---: | --- | :---: |\n| 1 |  | 2 |");
    expect(commit(ALIGNED, (g) => deleteColAt(g, 0))).toBe("| b |\n| :---: |\n| 2 |");
    expect(commit(ALIGNED, (g) => unmergeAt(mergeRect(g, 1, 0, 1, 1), 1, 0))).toBe("| a | b |\n| ---: | :---: |\n| 1 2 |  |");
  });

  it("keeps :::table when only one cell of a column is aligned", () => {
    const out = commit("| a | b |\n| --- | --- |\n| 1 | 2 |", (g) => { g[1]![0]!.style = { align: "right" }; });
    expect(out).toContain(":::table");
    expect(out).toContain('style="text-align:right"');
  });
});

const table = (html: string, open = ":::table") => `${open}\n${html}\n:::`;
describe("a table opens in the grid only when the grid can hold it", () => {
  it.each([
    ["what the editor writes", table('<table><tr><th colspan="2" style="background:#fde8e8;text-align:center">a &amp; b</th></tr><tr><td>1<br>2</td><td>&lt;b&gt;</td></tr></table>')],
    ["groups and line breaks", table("<table>\n  <thead><tr><th>a</th></tr></thead>\n  <tbody><tr>\n <td>1</td> </tr></tbody>\n</table>")],
    ["an aligned table", table("<table><tr><td>a</td></tr></table>", ":::table{align=center}")],
    ["an empty table", ":::table\n:::"],
  ])("opens %s", (_name, src) => expect(tableSourceEditable(src)).toBe(true));

  it.each([
    ["bold", table("<table><tr><td><strong>b</strong></td></tr></table>")],
    ["a link", table('<table><tr><td><a href="https://example.com">l</a></td></tr></table>')],
    ["an image", table('<table><tr><td><img src="x"></td></tr></table>')],
    ["a list", table("<table><tr><td><ul><li>x</li></ul></td></tr></table>")],
    ["a nested table", table("<table><tr><td><table><tr><td>x</td></tr></table></td></tr></table>")],
    ["another entity", table("<table><tr><td>a&nbsp;b</td></tr></table>")],
    ["another attribute", table('<table><tr><td class="x">a</td></tr></table>')],
    ["a style it does not keep", table('<table><tr><td style="font-weight:bold">a</td></tr></table>')],
    ["an unquoted span", table("<table><tr><td colspan=2>a</td></tr></table>")],
    ["a caption", table("<table><caption>c</caption><tr><td>a</td></tr></table>")],
    ["text around the table", table("note\n<table><tr><td>a</td></tr></table>")],
    ["a comment", table("<table><!-- c --><tr><td>a</td></tr></table>")],
    ["unclosed cells", table("<table><tr><td>a<td>b</tr></table>")],
    ["a label", table("<table><tr><td>a</td></tr></table>", ":::table[Prices]")],
    ["a table in a quote", "> | a | b |\n> | --- | --- |\n> | 1 | 2 |"],
    ["a table in a list item", "- | a | b |\n  | --- | --- |\n  | 1 | 2 |"],
    ["an indented table", "  | a | b |\n  | --- | --- |\n  | 1 | 2 |"],
  ])("refuses %s", (_name, src) => expect(tableSourceEditable(src)).toBe(false));

  const view = (doc: string) => new EditorView({ state: EditorState.create({ doc, extensions: [markdown({ extensions: [Table, directiveExtension] })] }) });
  it("does not rewrite a table it can't hold when the table is aligned", () => {
    const quoted = "> | a | b |\n> | --- | --- |\n> | 1 | 2 |";
    const v = view(quoted);
    expect(tableBlockAt(v.state, 4)).not.toBeNull();
    setTableAlign(v, 4, "center");
    expect(v.state.doc.toString()).toBe(quoted);

    const html = table("<table><tr><th><strong>b</strong></th></tr></table>", ":::table{align=center}");
    const h = view(html);
    setTableAlign(h, 3, "left");
    expect(h.state.doc.toString()).toContain("<strong>b</strong>");
  });
});
