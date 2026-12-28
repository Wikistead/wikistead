// @vitest-environment happy-dom
// `<br>` in a pipe table cell is a line break on the static render, in the reading view and in the cell
// editor, and nowhere else. Every other tag stays text.
import { describe, it, expect } from "vitest";
import { renderMarkdownToHtml, pipeCellToText, textToPipeCell } from "@wikistead/macro-render";
import { renderMarkdownToDom } from "./md-render";
import { renderCellInline, cellElToText } from "./table-cell-dom";
import { splitPipeRow } from "./table-model";
import { tableTier } from "./table";
import { tableInlineEditor } from "../live-preview/table-edit";
import { applyTier } from "../live-preview/macro-edit";
import { asMacroSource, type InnerEditHost } from "./registry";
import "./index";

const page = (cell: string) => `| ${cell} |\n| --- |\n| x |`;

// The first cell on each surface.
const surfaces: Record<string, (cell: string) => HTMLElement> = {
  static: (cell) => {
    const box = document.createElement("div");
    box.innerHTML = renderMarkdownToHtml(page(cell)).value;
    return box.querySelector("th")!;
  },
  "nested render": (cell) => {
    const box = document.createElement("div");
    box.append(renderMarkdownToDom(page(cell)));
    return box.querySelector("th")!;
  },
  "reading view": (cell) => {
    const th = document.createElement("th");
    renderCellInline(th, splitPipeRow(`| ${cell} |`)[0]!);
    return th;
  },
  "cell editor": (cell) => {
    const th = document.createElement("th");
    renderCellInline(th, splitPipeRow(`| ${cell} |`)[0]!, true);
    return th;
  },
};
// The cell as text, with ⏎ for a drawn break.
const shown = (el: HTMLElement): string => {
  el.querySelectorAll("br").forEach((br) => br.replaceWith("⏎"));
  return el.textContent!.replace(/\u200b/g, "");
};

describe.each(Object.entries(surfaces))("<br> in a table cell: %s", (name, render) => {
  it.each([
    ["a<br>b", "a⏎b"],
    ["a<br/>b<br />c<BR>d", "a⏎b⏎c⏎d"],
    ["a<br><br>b<br>", "a⏎⏎b⏎"],
    ["- a<br>- b", "- a⏎- b"],
    ["**a<br>b**", "a⏎b"],
    ["`a<br>b`", "a<br>b"],
    ["\\<br>", name === "cell editor" ? "\\<br>" : "<br>"],
    ["<br onclick=alert(1)>", "<br onclick=alert(1)>"],
    ["<b>x</b><img src=x onerror=alert(1)>", "<b>x</b><img src=x onerror=alert(1)>"],
  ])("%s", (cell, want) => {
    const el = render(cell);
    expect(el.querySelector("img, b, script, br[onclick]")).toBeNull();
    expect(shown(el)).toBe(want);
  });

  it("resolves marks around and beside a break", () => {
    expect(render("**a<br>**").querySelector("strong br")).not.toBeNull();
    expect(render("**a.**<br>b").querySelector("strong")?.textContent).toBe("a.");
  });
});

it("leaves <br> outside a table as text", () => {
  expect(renderMarkdownToHtml("a<br>b").value).toBe("<p>a&lt;br&gt;b</p>");
});

describe("cell text and pipe source", () => {
  it.each(["a<br>b", "**a<br>b**", "`<br>`", "$x<br>y$", "\\<br>", "a<br><br>", "[l](/x)<br>`c`", "\u2027a<br>"])("%s round-trips", (src) => {
    expect(textToPipeCell(pipeCellToText(src))).toBe(src);
  });
  it("refuses text a pipe cell would change", () => {
    for (const text of ["`a\nb`", "$x\ny$", "a\\\nb", "a<br>b"]) expect(textToPipeCell(text)).toBeNull();
  });
});

describe("editing a cell with <br>", () => {
  const source = "|A|B|\n|---|---|\n|**one**<br/>two|b|";
  function open(n: number) {
    document.body.innerHTML = "";
    const written: string[] = [];
    const host = {
      theme: "light", getSource: () => source, replaceSource: (s: string) => { written.push(applyTier(tableTier, asMacroSource(s))); }, exit() {},
      beginTextEdit: (t: HTMLElement) => { t.focus(); return { end() {} }; },
    } as unknown as InnerEditHost;
    const box = document.createElement("div");
    document.body.append(box);
    tableInlineEditor.mount(box, host);
    const td = box.querySelectorAll("td")[n]!;
    td.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    return { written, td, leave: () => td.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })) };
  }

  it("writes nothing when the cell is left untouched", () => {
    const { written, td, leave } = open(0);
    expect(td.querySelectorAll("br")).toHaveLength(1);
    leave();
    expect(written).toEqual([]);
  });
  it("keeps the break and the pipe table when the cell is edited", () => {
    const { written, td, leave } = open(0);
    td.append("!");
    leave();
    expect(written).toEqual(["| A | B |\n| --- | --- |\n| **one**<br>two! | b |"]);
  });
  it("keeps it when another cell is edited", () => {
    const { written, td, leave } = open(1);
    td.append("!");
    leave();
    expect(written).toEqual(["| A | B |\n| --- | --- |\n| **one**<br>two | b! |"]);
  });
  it("reads a typed <br> as a break", () => {
    const { written, td, leave } = open(1);
    td.append("<br>c");
    leave();
    expect(written[0]).toContain("| b<br>c |");
  });
  it("keeps a break at the end while typing after it", () => {
    const td = document.createElement("td");
    renderCellInline(td, "a\n", true);
    expect(td.lastChild!.textContent).toBe("\u200b");
    expect(cellElToText(td)).toBe("a\n\u200b");
  });
});
