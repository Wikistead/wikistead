// @vitest-environment happy-dom
// Editing a table cell reads its Markdown back from the rendered DOM. Whatever the renderer drew must
// come back as its own source, or the edit deletes content the user never touched.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderCellInline, cellElToText, stripZeroWidth } from "./table-cell-dom";
import { withImageHost } from "./md-render";
import { applyCellMark, CELL_MARKS } from "../live-preview/cell-inline-format";
import { tableInlineEditor } from "../live-preview/table-edit";
import type { InnerEditHost } from "./registry";
import "./index";

const ID = "11111111-2222-4333-8444-555555555555";

const CONSTRUCTS: [string, string][] = [
  ["mention", `[@Alice](/members/${ID})`],
  ["mention with a nested mark", `[@**Alice**](/members/${ID})`],
  ["link", "[docs](https://example.com/x)"],
  ["link with a title", '[docs](https://example.com "The docs")'],
  ["link in angle brackets", "[docs](<https://example.com/a b>)"],
  ["link with parentheses", "[docs](https://example.com/a_(b))"],
  ["link with no destination", "[docs]()"],
  ["link with a rejected scheme", "[run](javascript:alert(1))"],
  ["link to a local file", "[share](file:///srv/share)"],
  ["link around a mark", "[a **b** c](https://example.com)"],
  ["autolink", "<https://example.com>"],
  ["bare URL", "https://example.com/a_b_c"],
  ["external image", "![alt](https://example.com/x.png)"],
  ["attachment image", "![alt](wks-attachment:abc?align=left)"],
  ["attachment link", "[spec.pdf](wks-attachment:abc)"],
  ["inline math", "$x^2 + \\alpha$"],
  ["display math", "$$x^2$$"],
  ["code", "`a * b`"],
  ["code with a backtick", "``a ` b``"],
  ["code that is a backtick", "`` ` ``"],
  ["escaped star", "\\*not em\\*"],
  ["escaped bracket", "\\[x\\](y)"],
  ["raw HTML", "<b>x</b> &amp; <br>"],
  ["footnote reference", "note[^1]"],
  ["bare brackets", "[a][b]"],
  ["bold", "**b**"],
  ["bold with underscores", "__b__"],
  ["italic", "*i*"],
  ["italic with underscores", "_i_"],
  ["strikethrough", "~~s~~"],
  ["highlight", "==h=="],
  ["nested marks", "**a *b* ~~c~~**"],
  ["mark around a mention", `**ask [@Alice](/members/${ID})**`],
  ["mark around math", "**$x$**"],
  ["line break", "one\ntwo"],
  ["breaks at both ends", "\none\n\n"],
  ["line break in a mark", "**one\ntwo**"],
  ["line break in a link", "[one\ntwo](https://example.com)"],
  ["newline in code", "`one\ntwo`"],
  ["mention before a line break", `[@Alice](/members/${ID})\ntwo`],
  ["block syntax with a line break", "- one\n- two"],
  ["backslash before a line break", "one\\\ntwo"],
  ["block syntax", "- item"],
  ["heading syntax", "# h"],
];

function cell(md: string): HTMLElement {
  const el = document.createElement("td");
  // The strictest case: with an image host the renderer draws an <img>, which has no text at all.
  withImageHost({ resolve: async () => null } as never, () => renderCellInline(el, md, true));
  for (const n of Array.from(el.childNodes)) if (n.nodeValue === "\u200b") n.remove(); // the caret helpers at an edge
  document.body.appendChild(el);
  return el;
}

describe("a table cell read back from its rendered DOM", () => {
  beforeEach(() => { document.body.innerHTML = ""; });

  it.each(CONSTRUCTS)("keeps %s when nothing is edited", (_name, md) => {
    expect(cellElToText(cell(md))).toBe(md);
  });

  it.each(CONSTRUCTS)("keeps %s when text around it is edited", (_name, md) => {
    const el = cell(`pre ${md} post`);
    el.prepend(document.createTextNode("X"));
    el.append(document.createTextNode("Y"));
    expect(cellElToText(el)).toBe(`Xpre ${md} postY`);
  });

  it.each([
    ["**b**", "strong", "**bX**"],
    ["__b__", "strong", "__bX__"],
    ["==h==", "mark", "==hX=="],
    ['[docs](https://example.com "The docs")', "a", '[docsX](https://example.com "The docs")'],
    ["[docs](<https://example.com/a b>)", "a", "[docsX](<https://example.com/a b>)"],
    ["``a ` b``", "code", "``a ` bX``"],
  ])("keeps the delimiters of %s when its own text is edited", (md, tag, want) => {
    const el = cell(md);
    el.querySelector(tag)!.append("X");
    expect(cellElToText(el)).toBe(want);
  });

  it("lengthens a code fence when a backtick is typed into it", () => {
    const el = cell("`a`");
    el.querySelector("code")!.append("`b`");
    expect(cellElToText(el)).toBe("`` a`b` ``");
  });

  it("keeps `_i_` italic when a letter is typed next to it", () => {
    const el = cell("_i_");
    el.append("x");
    expect(cellElToText(el)).toBe("*i*x");
  });

  it("deletes an element only when the user deletes it", () => {
    const el = cell(`a [@Alice](/members/${ID}) b`);
    el.querySelector(".cm-lp-mention")!.remove();
    expect(cellElToText(el)).toBe("a  b");
  });

  it("keeps an image inside a mark that is toggled off", () => {
    const el = cell("**![alt](wks-attachment:abc) b**");
    const r = document.createRange();
    r.selectNodeContents(el);
    const sel = window.getSelection()!; sel.removeAllRanges(); sel.addRange(r);
    applyCellMark(el, CELL_MARKS.find((m) => m.id === "bold")!);
    expect(cellElToText(el)).toBe("![alt](wks-attachment:abc) b");
  });

  it("keeps a link's title in both halves when only part of it is made bold", () => {
    const md = 'see [the docs](https://example.com "Title")';
    const el = cell(md);
    const bold = CELL_MARKS.find((m) => m.id === "bold")!;
    const r = document.createRange();
    r.setStart(el.firstChild!, 0);
    r.setEnd(el.querySelector("a")!.firstChild!, 3);
    const sel = window.getSelection()!; sel.removeAllRanges(); sel.addRange(r);
    applyCellMark(el, bold);
    expect(cellElToText(el)).toBe('**see [the](https://example.com "Title")**[ docs](https://example.com "Title")');
    applyCellMark(el, bold);
    expect(cellElToText(el)).toBe(md);
  });

  it("removes a link whose text was deleted", () => {
    const el = cell("a [docs](https://example.com) b");
    el.querySelector("a")!.textContent = "";
    expect(cellElToText(el)).toBe("a  b");
  });

  it("locks what cannot be typed into, only while editing", () => {
    const md = `**b** [l](https://example.com) $x$ [@A](/members/${ID}) [bad](javascript:x)`;
    const el = document.createElement("td");
    renderCellInline(el, md, true);
    expect(Array.from(el.querySelectorAll("[contenteditable=false]")).map((n) => n.className || n.tagName))
      .toEqual(["cm-lp-math cm-lp-math-inline", "mention cm-lp-mention", "SPAN"]);
    renderCellInline(el, md);
    expect(el.querySelector("[contenteditable]")).toBeNull();
  });

  it("does not trust markup it did not draw", () => {
    const el = cell("a");
    el.insertAdjacentHTML("beforeend", '<span data-source="[x](/members/y)" contenteditable="false">z</span><img src="x" alt="y">');
    expect(cellElToText(el)).toBe("az");
  });

  it("never turns a source into a live link the renderer would refuse", () => {
    const el = cell("[run](javascript:alert(1))");
    el.append("!");
    const again = cell(cellElToText(el));
    expect(again.querySelector("a")).toBeNull();
    expect(again.textContent).toBe("run!");
  });
});

describe("the table editor", () => {
  const source = `| H |\n| :---: |\n| ask [@Alice](/members/${ID}) |`;
  function open(): { written: string[]; td: HTMLElement } {
    document.body.innerHTML = "";
    const written: string[] = [];
    const host = {
      theme: "light", getSource: () => source, replaceSource: (s: string) => { written.push(s); }, exit() {},
      beginTextEdit: (t: HTMLElement) => { t.focus(); return { end() {} }; },
    } as unknown as InnerEditHost;
    const box = document.createElement("div");
    document.body.appendChild(box);
    tableInlineEditor.mount(box, host);
    const td = box.querySelector("td")!;
    td.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    expect(td.getAttribute("contenteditable")).toBe("true");
    return { written, td };
  }

  it.each(["Enter", "Escape"])("writes nothing when a cell is left untouched with %s", (key) => {
    const { written, td } = open();
    td.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    expect(written).toEqual([]);
    expect(td.hasAttribute("contenteditable")).toBe(false);
    expect(td.textContent).toContain("ask @Alice");
  });

  it("writes nothing when an untouched cell loses focus", () => {
    const { written, td } = open();
    td.dispatchEvent(new FocusEvent("blur"));
    expect(written).toEqual([]);
  });

  const select = (from: [Node, number], to: [Node, number]) => {
    const r = document.createRange();
    r.setStart(...from); r.setEnd(...to);
    const sel = window.getSelection()!; sel.removeAllRanges(); sel.addRange(r);
  };
  const clipboard = (type: string, td: HTMLElement, data: Record<string, string> = {}): Record<string, string> => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(e, { clipboardData: { setData: (t: string, v: string) => { data[t] = v; }, getData: (t: string) => data[t] ?? "" } });
    td.dispatchEvent(e);
    return data;
  };
  const LINK = '[the docs](https://example.com "Title")';

  it.each([
    ["everything", `ask [@Alice](/members/${ID}) ${LINK} **b**`],
    ["a mention with a line break", `[@Alice](/members/${ID})\ntwo`],
  ])("copies %s as its source, and pastes it back whole", (_name, md) => {
    const { td } = open();
    renderCellInline(td, md, true);
    select([td, 0], [td, td.childNodes.length]);
    const data = clipboard("copy", td);
    expect(data["text/plain"]).toBe(md);
    td.textContent = "";
    select([td, 0], [td, 0]);
    clipboard("paste", td, data);
    expect(stripZeroWidth(cellElToText(td))).toBe(md);
    expect(td.querySelector(".cm-lp-mention")?.getAttribute("contenteditable")).toBe("false");
  });

  it.each([" beta", "beta ", " **beta** ", " "])("keeps the spaces at the edges of copied text (%j)", (part) => {
    const { td } = open();
    renderCellInline(td, "ab", true);
    select([td.firstChild!, 1], [td.firstChild!, 1]);
    clipboard("paste", td, { "text/plain": part, "text/markdown": part });
    expect(stripZeroWidth(cellElToText(td))).toBe(`a${part}b`);
  });

  it("keeps the title of a link that is copied in part", () => {
    const { td } = open();
    renderCellInline(td, `see ${LINK}`, true);
    select([td.firstChild!, 0], [td.querySelector("a")!.firstChild!, 3]);
    expect(clipboard("copy", td)["text/plain"]).toBe('see [the](https://example.com "Title")');
  });

  it("pastes into a link as text, because a link cannot hold another", () => {
    const { td } = open();
    renderCellInline(td, LINK, true);
    const text = td.querySelector("a")!.firstChild!;
    select([text, 3], [text, 3]);
    clipboard("paste", td, { "text/plain": "[x](/y)", "text/markdown": "[x](/y)" });
    expect(cellElToText(td)).toBe('[thex docs](https://example.com "Title")');
  });

  it("selects the cell, not the page, with Ctrl+A", () => {
    const { td } = open();
    const key = new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true, cancelable: true });
    td.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(true);
    expect(clipboard("copy", td)["text/plain"]).toBe(stripZeroWidth(cellElToText(td)));
  });

  it("does not leave the page when a link in a cell is clicked", () => {
    const { td } = open();
    renderCellInline(td, `${LINK} https://example.com/bare`, true);
    for (const a of Array.from(td.querySelectorAll("a"))) {
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      a.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
    }
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    td.querySelector("a")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
    expect(opened).toHaveBeenCalledWith("https://example.com/", "_blank", "noopener,noreferrer");
    opened.mockRestore();
  });

  it("writes the mention back with an edit beside it", () => {
    const { written, td } = open();
    td.prepend("please ");
    td.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(written).toHaveLength(1);
    expect(written[0]).toContain(`please ask [@Alice](/members/${ID})`);
  });
});
