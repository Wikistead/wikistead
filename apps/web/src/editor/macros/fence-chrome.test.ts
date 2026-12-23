// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import "./index";
import { renderMarkdownToDom } from "./md-render";

// Line numbers, highlighted lines and the filename tab also appear on the read surface, using the
// same per-line classes as the editor.
const render = (src: string): HTMLElement => {
  const host = document.createElement("div");
  host.appendChild(renderMarkdownToDom(src));
  return host;
};

describe("the read surface keeps a fence's chrome", () => {
  it("numbers the lines when the fence asks for numbers", () => {
    const host = render('```js showLineNumbers\nconst x = 1;\nconst y = 2;\n```');
    const lines = host.querySelectorAll(".cm-lp-code-numbered");
    expect(lines.length, "one numbered element per line").toBe(2);
    expect(lines[0]!.getAttribute("data-linenum")).toBe("1");
    expect(lines[1]!.getAttribute("data-linenum")).toBe("2");
  });

  it("bands the highlighted lines, and only those", () => {
    const host = render('```js {2}\nconst x = 1;\nconst y = 2;\nconst z = 3;\n```');
    const banded = Array.from(host.querySelectorAll(".cm-lp-code-hl"));
    expect(banded.length).toBe(1);
    expect(banded[0]!.textContent).toContain("const y = 2;");
  });

  it("keeps the filename tab", () => {
    const host = render('```js title="app.js"\nconst x = 1;\n```');
    expect(host.querySelector(".cm-lp-code-title")?.textContent).toBe("app.js");
  });

  it("renders a plain fence as a single code node", () => {
    const host = render("```js\nconst x = 1;\n```");
    expect(host.querySelectorAll(".cm-lp-code-numbered").length).toBe(0);
    expect(host.querySelectorAll(".cm-lp-code-hl").length).toBe(0);
    expect(host.querySelector("pre code")?.textContent).toContain("const x = 1;");
  });
});

// A language-less fence whose first token is an attribute renders that attribute instead of a
// language badge.
describe("language-less fences keep their chrome on the read surface", () => {
  it('```title="AA" renders the filename tab and no language badge text', () => {
    const host = render('```title="AA"\nconst x = 1;\n```');
    expect(host.querySelector(".cm-lp-code-title")?.textContent).toBe("AA");
    expect(host.textContent).not.toContain('title="AA"');
  });
  it("```showLineNumbers numbers the lines", () => {
    const host = render("```showLineNumbers\nconst x = 1;\nconst y = 2;\n```");
    expect(host.querySelectorAll(".cm-lp-code-numbered").length).toBe(2);
  });
  it("```{1} bands the first line", () => {
    const host = render("```{1}\nconst x = 1;\nconst y = 2;\n```");
    const banded = Array.from(host.querySelectorAll(".cm-lp-code-hl"));
    expect(banded.length).toBe(1);
    expect(banded[0]!.textContent).toContain("const x = 1;");
  });
});
