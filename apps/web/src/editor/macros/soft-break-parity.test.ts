// @vitest-environment happy-dom
// Soft line breaks render as <br> so static output matches the editor, which shows the source
// lines. Covers the DOM renderer used by export. A quote continuation drops the space after `>`,
// and a block's trailing newline is not a break.
import { describe, it, expect } from "vitest";
import { renderMarkdownToDom } from "./md-render";

const html = (md: string): string => {
  const d = document.createElement("div");
  d.appendChild(renderMarkdownToDom(md));
  return d.innerHTML;
};

describe("soft line breaks", () => {
  it("render as a break in a paragraph", () => {
    expect(html("para one\npara two\n")).toBe("<p>para one<br>para two</p>");
  });

  it("render in a quote without indenting the continued line", () => {
    expect(html("> quote line one\n> quote line two\n")).toBe(
      "<blockquote><p>quote line one<br>quote line two</p></blockquote>",
    );
  });

  it("render in a list item's continuation", () => {
    expect(html("- item one\n  continued\n")).toBe("<ul><li><p>item one<br>continued</p></li></ul>");
  });

  it("render before an inline node", () => {
    // The break is emitted lazily, so make sure it is not lost before an inline node.
    expect(html("line one\n**bold** after\n")).toBe("<p>line one<br><strong>bold</strong> after</p>");
  });

  it("do not add a trailing break at the end of a block", () => {
    expect(html("just one line\n")).toBe("<p>just one line</p>");
    expect(html("# heading\n")).toBe("<h1>heading</h1>");
  });

  it("leave hard breaks as a single break", () => {
    // `line\` is an explicit hard break and must produce one <br>.
    expect(html("line one\\\nline two\n")).toBe("<p>line one<br>line two</p>");
  });

  it("leave blank lines separating paragraphs", () => {
    expect(html("one\n\ntwo\n")).toBe("<p>one</p><p>two</p>");
  });
});
