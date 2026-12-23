// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from "vitest";
import { applyCellMark, applyCellLink, CELL_MARKS } from "./cell-inline-format";
import { renderCellInline, cellElToText } from "../macros/table-cell-dom";
import { safeHref } from "../macros/md-render";

// Table cells are WYSIWYG: Bold wraps the selection in <strong>, cellElToText serialises back to
// Markdown and renderCellInline renders it again. Raw HTML in the source renders as text.
const mark = (id: string) => CELL_MARKS.find((m) => m.id === id)!;

function cell(md: string): HTMLElement {
  const el = document.createElement("td");
  el.contentEditable = "true";
  renderCellInline(el, md); // WYSIWYG render of the Markdown source
  document.body.appendChild(el);
  return el;
}
// select the visible characters [from,to) of a single-text-node run inside `el`
function selectText(el: HTMLElement, needle: string) {
  const tn = Array.from(el.childNodes).find((n) => n.nodeType === Node.TEXT_NODE && (n.nodeValue ?? "").includes(needle)) as Text;
  const start = (tn.nodeValue ?? "").indexOf(needle);
  const r = document.createRange();
  r.setStart(tn, start); r.setEnd(tn, start + needle.length);
  const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
}

describe("WYSIWYG cell marks", () => {
  beforeEach(() => { document.body.innerHTML = ""; });

  it("wraps bold in <strong> and serialises to `**…**`", () => {
    const el = cell("hello world");
    selectText(el, "hello");
    expect(applyCellMark(el, mark("bold"))).toBe(true);
    expect(el.querySelector("strong")?.textContent).toBe("hello"); // shown bold, with no literal **
    expect(cellElToText(el)).toBe("**hello** world"); // source round-trips
  });

  for (const [id, tag, open, close] of [["italic", "em", "*", "*"], ["strike", "s", "~~", "~~"], ["code", "code", "`", "`"]] as const) {
    it(`${id} → <${tag}> + ${open}…${close}`, () => {
      const el = cell("ab cd");
      selectText(el, "cd");
      applyCellMark(el, mark(id));
      expect(el.querySelector(tag)?.textContent).toBe("cd");
      expect(cellElToText(el)).toBe(`ab ${open}cd${close}`);
    });
  }

  it("applyCellLink wraps in <a href=url> and serialises to [text](url)", () => {
    const el = cell("see docs");
    selectText(el, "docs");
    expect(applyCellLink(el, "https://example.com/x", safeHref)).toBe(true);
    const a = el.querySelector("a");
    expect(a?.textContent).toBe("docs");
    expect(a?.getAttribute("href")).toBe("https://example.com/x");
    expect(cellElToText(el)).toBe("see [docs](https://example.com/x)"); // the real destination survives
  });

  it("rejects a dangerous URL via safeHref", () => {
    const el = cell("see docs");
    selectText(el, "docs");
    expect(applyCellLink(el, "javascript:alert(1)", safeHref)).toBe(false);
    expect(el.querySelector("a")).toBeNull(); // stays plain text
    expect(cellElToText(el)).toBe("see docs");
  });

  it("wraps a mark spanning a <br> per line", () => {
    const el = cell("one\ntwo");
    // select across the <br>: from "one" start to "two" end
    const texts = Array.from(el.childNodes).filter((n) => n.nodeType === Node.TEXT_NODE) as Text[];
    const r = document.createRange();
    r.setStart(texts[0]!, 0);
    r.setEnd(texts[texts.length - 1]!, (texts[texts.length - 1]!.nodeValue ?? "").length);
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
    expect(applyCellMark(el, mark("bold"))).toBe(true);
    // One <strong> per line, so cellElToText closes the mark on each line.
    expect(el.querySelectorAll("strong").length).toBe(2);
    expect(el.querySelector("br")).toBeTruthy(); // the line break survives outside the marks
    expect(cellElToText(el)).toBe("**one**\n**two**");
    // and it re-renders WYSIWYG (both lines bold, no literal **)
    const el2 = cell("**one**\n**two**");
    expect(el2.querySelectorAll("strong").length).toBe(2);
    expect(el2.textContent).toBe("onetwo"); // no literal ** (happy-dom textContent drops the <br>)
  });

  it("renders existing marks in place and round-trips", () => {
    const el = cell("a **b** c *d*");
    expect(el.querySelector("strong")?.textContent).toBe("b"); // ** hidden, shown bold
    expect(el.querySelector("em")?.textContent).toBe("d");
    expect(el.textContent).toBe("a b c d"); // no literal ** / * visible
    expect(cellElToText(el)).toBe("a **b** c *d*"); // back to source
  });

  it("preserves <br> line breaks across the round-trip", () => {
    const el = cell("one\ntwo");
    expect(el.querySelector("br")).toBeTruthy();
    expect(cellElToText(el)).toBe("one\ntwo");
  });

  it("renders raw HTML in the source as text", () => {
    const el = cell("x <img src=q onerror=alert(1)> y");
    expect(el.querySelector("img")).toBeNull(); // no live <img>
    expect(el.textContent).toContain("<img"); // shown as literal text
  });

  it("toggles off a fully marked selection", () => {
    const el = cell("a **b** c");
    // select exactly the bold text "b" (inside the <strong>)
    const strong = el.querySelector("strong")!;
    const r = document.createRange();
    r.selectNodeContents(strong);
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
    expect(applyCellMark(el, mark("bold"))).toBe(true);
    expect(el.querySelector("strong")).toBeNull(); // mark removed
    expect(cellElToText(el)).toBe("a b c");
  });

  it("splits a mark when only part of it is selected", () => {
    const el = cell("**abcdef**");
    const strong = el.querySelector("strong")!;
    const t = strong.firstChild as Text; // "abcdef"
    const r = document.createRange();
    r.setStart(t, 2); r.setEnd(t, 4); // "cd"
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
    expect(applyCellMark(el, mark("bold"))).toBe(true);
    expect(cellElToText(el)).toBe("**ab**cd**ef**"); // outside parts keep the mark
  });

  it("unifies a mixed selection, then removes on a second press", () => {
    const el = cell("a **b** c");
    const r = document.createRange();
    r.selectNodeContents(el); // whole cell: plain "a ", bold "b", plain " c"
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
    expect(applyCellMark(el, mark("bold"))).toBe(true);
    expect(el.querySelectorAll("strong").length).toBe(1); // one unified element
    expect(cellElToText(el)).toBe("**a b c**");
    // second press on the (re-selected whole cell) removes it all
    expect(applyCellMark(el, mark("bold"))).toBe(true);
    expect(el.querySelector("strong")).toBeNull();
    expect(cellElToText(el)).toBe("a b c");
  });

  it("keeps a nested italic when removing bold", () => {
    const el = cell("**a *i* b**");
    const strong = el.querySelector("strong")!;
    const r = document.createRange();
    r.selectNodeContents(strong);
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
    expect(applyCellMark(el, mark("bold"))).toBe(true);
    expect(el.querySelector("strong")).toBeNull();
    expect(el.querySelector("em")?.textContent).toBe("i"); // italic survives
    expect(cellElToText(el)).toBe("a *i* b");
  });

  it("multi-line (<br>) fully marked selection toggles off on both lines", () => {
    const el = cell("**one**\n**two**");
    const r = document.createRange();
    r.selectNodeContents(el); // both bold lines + the <br>
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
    expect(applyCellMark(el, mark("bold"))).toBe(true);
    expect(el.querySelector("strong")).toBeNull();
    expect(el.querySelector("br")).toBeTruthy(); // the line break survives
    expect(cellElToText(el)).toBe("one\ntwo");
  });

  it("keeps trailing whitespace outside the mark", () => {
    // `**one **` is not emphasis in CommonMark, so the space must land outside the delimiters.
    const el = cell("one two");
    const tn = el.firstChild as Text; // "one two"
    const r = document.createRange();
    r.setStart(tn, 0); r.setEnd(tn, 4); // "one " (with the trailing space)
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
    expect(applyCellMark(el, mark("bold"))).toBe(true);
    expect(cellElToText(el)).toBe("**one** two"); // space outside
    // and it re-renders as bold (not a literal **)
    const el2 = cell("**one** two");
    expect(el2.querySelector("strong")?.textContent).toBe("one");
  });

  it("toggles off a selection that includes a trailing space", () => {
    // The peeled-off space is its own blank text node, and the toggle must not count it as unmarked.
    const el = cell("one two");
    const tn = el.firstChild as Text; // "one two"
    const r = document.createRange();
    r.setStart(tn, 0); r.setEnd(tn, 4); // "one " (with the trailing space)
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
    expect(applyCellMark(el, mark("bold"))).toBe(true);
    expect(el.querySelector("strong")?.textContent).toBe("one"); // space peeled outside
    expect(cellElToText(el)).toBe("**one** two");
    // applyCellMark restores the "one " selection, so a second press removes the mark.
    expect(applyCellMark(el, mark("bold"))).toBe(true);
    expect(el.querySelector("strong")).toBeNull();
    expect(cellElToText(el)).toBe("one two");
  });

  it("moves inner-edge whitespace outside the delimiters", () => {
    // a <strong> whose inner text has edge spaces (from any path) must serialise to valid Markdown.
    const el = document.createElement("td");
    const strong = document.createElement("strong");
    strong.textContent = " mid "; // leading + trailing space inside the mark
    el.appendChild(strong);
    expect(cellElToText(el)).toBe(" **mid** "); // spaces hoisted out of the **
    // an all-whitespace mark serialises to just its text (no empty `****`)
    const el2 = document.createElement("td");
    const em = document.createElement("em"); em.textContent = "  ";
    el2.appendChild(em);
    expect(cellElToText(el2)).toBe("  "); // no `**` at all
  });

  it("multi-line select with a trailing space per line → each line's mark is valid", () => {
    // Line 1 ends with a space, which must end up outside the delimiters.
    const el = cell("one \ntwo");
    const r = document.createRange();
    r.selectNodeContents(el);
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
    expect(applyCellMark(el, mark("bold"))).toBe(true);
    expect(el.querySelectorAll("strong").length).toBe(2); // both lines wrapped
    expect(cellElToText(el)).toBe("**one** \n**two**"); // line-1 space outside the **
    // no literal ** / **** leaks and both lines re-render bold
    const el2 = cell(cellElToText(el));
    expect(el2.querySelectorAll("strong").length).toBe(2);
    expect(el2.textContent).not.toContain("*");
  });

  it("a collapsed / out-of-cell selection is a no-op", () => {
    const el = cell("abc");
    const other = document.createElement("div"); other.textContent = "zzz"; document.body.appendChild(other);
    const r = document.createRange(); r.selectNodeContents(other);
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
    expect(applyCellMark(el, mark("bold"))).toBe(false);
    expect(cellElToText(el)).toBe("abc");
  });
});
