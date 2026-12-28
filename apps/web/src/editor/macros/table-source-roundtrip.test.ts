// @vitest-environment happy-dom
// The table editor rewrites the whole block on every commit. One edited cell must leave the other cells,
// the columns' align and the table itself as they were.
import { describe, it, expect } from "vitest";
import { parseTableSource, toHtml, insertRowAt, insertColAt, deleteColAt, mergeRect, unmergeAt, type Grid } from "./table-model";
import { tableTier } from "./table";
import { asMacroSource } from "./registry";
import { applyTier } from "../live-preview/macro-edit";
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
    ["HTML written as text", "| <b>x</b> | &nbsp; |\n| --- | --- |\n| 1 | y |", "| <b>x</b> | &nbsp; |\n| --- | --- |\n| 1 | z |"],
  ])("keeps %s", (_name, src, want) => {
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
