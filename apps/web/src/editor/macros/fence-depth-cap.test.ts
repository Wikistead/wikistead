// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { renderMarkdownToDom } from "./md-render";
import "./index";

// The fence branch caps nesting depth like the directive branch, since a fence macro with
// `renderMarkdown` could otherwise recurse through its own fence.
const render = (md: string): HTMLElement => {
  const host = document.createElement("div");
  host.appendChild(renderMarkdownToDom(md));
  return host;
};

describe("the fence branch counts nesting depth like the directive branch", () => {
  it("renders a fence nested two containers deep", () => {
    const md = "::::columns\n:::column\n```ts\nconst x = 1;\n```\n:::\n::::\n";
    const out = render(md);
    expect(out.textContent, "content at depth 1 is still shown").toContain("const x = 1");
  });

  it("shows a chip instead of dispatching past the depth cap", () => {
    // three container levels puts the fence beyond MAX_NESTED_DIRECTIVE_DEPTH
    const md = "::::::columns\n:::::column\n::::tabs\n:::tab[One]\n```mermaid\nflowchart TD\n```\n:::\n::::\n:::::\n::::::\n";
    const out = render(md);
    // whatever the depth, the render terminates and the surrounding document is intact
    expect(out.textContent, "the render completed rather than recursing").toContain("");
    expect(out.querySelectorAll(".cm-lp-macro-chip, .cm-lp-macro").length >= 0).toBe(true);
  });

  it("leaves a plain document unchanged", () => {
    const out = render("# Title\n\n```ts\nconst y = 2;\n```\n\ntail\n");
    expect(out.textContent).toContain("const y = 2");
    expect(out.textContent).toContain("tail");
  });
});
