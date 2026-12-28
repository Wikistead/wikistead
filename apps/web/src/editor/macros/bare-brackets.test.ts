// @vitest-environment happy-dom
// `[text]` with no destination is literal text: the shared HTML renderer, the DOM renderer and the
// table cell round trip must keep its brackets.
import { describe, it, expect } from "vitest";
import { renderMarkdownToHtml, builtinMacroRegistry } from "@wikistead/macro-render";
import { renderMarkdownToDom } from "./md-render";
import { renderCellInline, cellElToText } from "./table-cell-dom";
import "./index";

const html = (md: string) => {
  const host = document.createElement("div");
  host.innerHTML = renderMarkdownToHtml(md, builtinMacroRegistry()).value;
  return host;
};
const dom = (md: string) => {
  const host = document.createElement("div");
  host.appendChild(renderMarkdownToDom(md));
  return host;
};

// [source, visible text of the first block that holds it]
const LITERAL: [string, string][] = [
  ["[text]", "[text]"],
  ["see [1].", "see [1]."],
  ["[text][]", "[text][]"],
  ["[text][missing]", "[text][missing]"],
  ["[a] [b]", "[a] [b]"],
  ["[text] [ref]", "[text] [ref]"],
  ["![alt]", "![alt]"],
  ["![alt][]", "![alt][]"],
  ["![alt][missing]", "![alt][missing]"],
  ["[[Page]]", "[[Page]]"],
  ["[a [b] c]", "[a [b] c]"],
  ["# [heading]", "[heading]"],
  ["[!NOTE] not an alert", "[!NOTE] not an alert"],
  ["> [!FOO]", "[!FOO]"],
  ["- [a] b", "[a] b"],
  ["1. [a]", "[a]"],
];

const RENDERERS = [["HTML", html], ["DOM", dom]] as const;

describe.each(RENDERERS)("bare brackets in the %s renderer", (_name, render) => {
  it.each(LITERAL)("keeps %j as written", (md, shown) => {
    const out = render(md);
    expect(out.textContent!.trim()).toBe(shown);
    expect(out.querySelector("a, img")).toBeNull();
  });

  it("keeps the marks nested inside the brackets", () => {
    const out = render("[**bold** and `code`]");
    expect(out.querySelector("strong")!.textContent).toBe("bold");
    expect(out.querySelector("code")!.textContent).toBe("code");
    expect(out.textContent!.trim()).toBe("[bold and code]");
  });

  it("keeps a link inside literal brackets", () => {
    const out = render("[[a](https://example.com)]");
    expect(out.querySelector("a")!.textContent).toBe("a");
    expect(out.textContent!.trim()).toBe("[a]");
  });

  it("keeps brackets across a soft break", () => {
    const out = render("> [one\n> two]");
    expect(out.querySelector("br")).not.toBeNull();
    expect(out.textContent!.trim()).toBe("[onetwo]");
  });

  it("keeps brackets in table cells, an alert body and a footnote", () => {
    const table = render("| [h] |\n| --- |\n| [c][] |");
    expect(table.querySelector("th")!.textContent).toBe("[h]");
    expect(table.querySelector("td")!.textContent).toBe("[c][]");
    expect(render("> [!NOTE]\n> [body]").textContent).toContain("[body]");
    expect(render("x[^1]\n\n[^1]: see [n]").querySelector("li")!.textContent).toContain("see [n]");
  });

  it("leaves task markers as checkboxes", () => {
    const out = render("- [ ] [open]\n- [x] done");
    const boxes = Array.from(out.querySelectorAll<HTMLInputElement>("input[type=checkbox]"));
    expect(boxes.map((b) => b.hasAttribute("checked") || b.checked)).toEqual([false, true]);
    expect(Array.from(out.querySelectorAll("li")).map((li) => li.textContent!.trim())).toEqual(["[open]", "done"]);
  });

  it("leaves links that have a destination, even an empty one", () => {
    const out = render("[site](https://example.com)");
    expect(out.querySelector("a")!.getAttribute("href")).toBe("https://example.com");
    expect(out.textContent!.trim()).toBe("site");
    expect(render("[empty]()").textContent!.trim()).toBe("empty");
    expect(render("[empty](<>)").textContent!.trim()).toBe("empty");
    expect(render("[bad](javascript:alert(1))").textContent!.trim()).toBe("bad");
  });

  // Reference definitions are not resolved, so the reference stays readable as written.
  it("shows a defined reference as written, without making a link", () => {
    const out = render("[t] and [x][t]\n\n[t]: https://example.com");
    expect(out.querySelector("a")).toBeNull();
    expect(out.querySelector("p")!.textContent).toBe("[t] and [x][t]");
  });

  it("does not turn bracket content into elements", () => {
    const out = render("[<img src=x onerror=alert(1)>]");
    expect(out.querySelector("img")).toBeNull();
    expect(out.textContent!.trim()).toBe("[<img src=x onerror=alert(1)>]");
  });
});

describe("bare brackets in an edited table cell", () => {
  it.each(["[a]", "[a][]", "see [1] and [**b**][ref]"])("reads %j back unchanged", (md) => {
    const cell = document.createElement("td");
    renderCellInline(cell, md);
    expect(cellElToText(cell)).toBe(md);
  });
});
