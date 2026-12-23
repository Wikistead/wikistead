// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { renderMarkdownToDom } from "./md-render";
import { renderHtmlTable, tableMacro } from "./table";
import { asMacroSource } from "./registry";

// Which kind each cell is marked as. The resulting layout is checked in tests/e2e/specs/table-width.spec.ts.
const fits = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLElement>("td")).map((c) => c.dataset.fit ?? "");
const pipe = (...cells: string[]) =>
  fits(renderMarkdownToDom(`| ${cells.map(() => "h").join(" | ")} |\n| ${cells.map(() => "-").join(" | ")} |\n| ${cells.join(" | ")} |\n`));

describe("table cell kinds", () => {
  it("keeps dates, numbers and yes/no whole, counting a CJK character as two", () => {
    expect(pipe("2026-12-22", "1,234,567", "はい", "確認済みです", "確認済みですね")).toEqual(["short", "short", "short", "short", "words"]);
  });

  it("holds ordinary words together, but not a long token", () => {
    expect(pipe("Responsibilities of the owner", "see https://example.com/a/very/long/path", "日本語の文章がここに入ります", "日本語の中にWIKISTEAD_LONG_IDENTIFIERがある"))
      .toEqual(["words", "", "words", ""]);
  });

  it("measures each line of a cell on its own", () => {
    expect(fits(renderHtmlTable("<table><tr><td>2026-12-22<br>2026-12-23</td></tr></table>"))).toEqual(["short"]);
  });

  it("gives a sized column to every cell in it, across a colspan", () => {
    const t = renderHtmlTable('<table><tr><th>a</th><th style="width:60px">b</th></tr><tr><td>x</td><td>y</td></tr><tr><td colspan="2">z</td></tr></table>');
    expect(fits(t)).toEqual(["short", "fixed", "short"]);
    expect(t.querySelectorAll("th")[1]!.style.minWidth).toBe("60px");
  });

  it("marks a table with many columns, which paper has to squeeze", () => {
    const row = (n: number) => `<table><tr>${"<td>a</td>".repeat(n)}</tr></table>`;
    expect(renderHtmlTable(row(6)).dataset.dense).toBeUndefined();
    expect(renderHtmlTable(row(7)).dataset.dense).toBe("");
  });

  it("puts a :::table in the same scroll box a pipe table has", () => {
    const el = tableMacro.liveRender!(asMacroSource("<table><tr><td>a</td></tr></table>"), { theme: "light" } as never);
    expect(el.className).toBe("cm-lp-table-scroll");
    expect(el.firstElementChild!.getAttribute("data-testid")).toBe("macro-table");
  });
});
