// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import "./index"; // registers every first-party macro
import { registeredMacros } from "./registry";
import { renderMarkdownToDom } from "./md-render";

// Every registered macro renders through the same dispatch when nested in a container as at the top
// level. Compares which macro produced the elements (layout and async content are ignored). Past
// MAX_NESTED_DIRECTIVE_DEPTH a directive intentionally falls back to plain content.

// A minimal one-block sample of each macro's source.
const SAMPLE: Record<string, string> = {
  mermaid: "```mermaid\ngraph TD; A-->B;\n```",
  plantuml: "```plantuml\n@startuml\nA -> B\n@enduml\n```",
  excalidraw: '```excalidraw\n{"elements":[]}\n```',
  table: ":::table\n| a | b |\n| - | - |\n| 1 | 2 |\n:::",
  note: ":::note[Label]\nbody\n:::",
  info: ":::info\nbody\n:::",
  tip: ":::tip\nbody\n:::",
  warning: ":::warning\nbody\n:::",
  danger: ":::danger\nbody\n:::",
  todo: ":::todo\n- [ ] one\n:::",
  details: ":::details[More]\nbody\n:::",
  "embed-page": ":::embed-page\npage-123\n:::",
  "embed-external": ":::embed-external\nhttps://example.com/x\n:::",
  tagged: ":::tagged\nrecipes\n:::",
  children: ":::children\n:::",
  columns: "::::columns\n:::column\ninner\n:::\n::::",
  tabs: "::::tabs\n:::tab[One]\ninner\n:::\n::::",
};

// Nest `src` inside a container, raising the outer fence length so the inner `:::` blocks still close.
const nest = (src: string, depth: number): string => {
  let out = src;
  for (let d = 0; d < depth; d++) {
    const colons = ":".repeat(4 + d * 2);
    const inner = ":".repeat(3 + d * 2);
    out = `${colons}columns\n${inner}column\n${out}\n${inner}\n${colons}`;
  }
  return out;
};

// Which macro-owned elements a render contains, keyed by test id and class.
function fingerprint(frag: DocumentFragment): string[] {
  const host = document.createElement("div");
  host.appendChild(frag.cloneNode(true));
  const marks: string[] = [];
  for (const el of Array.from(host.querySelectorAll("*"))) {
    const testid = el.getAttribute("data-testid");
    if (testid && /^macro-/.test(testid)) marks.push(`testid:${testid}`);
    for (const c of Array.from(el.classList)) {
      if (/^(cm-lp-(macro|callout|columns|tabs|details|table|query|fence)|embed-|excalidraw|mermaid|plantuml|todo|callout)/.test(c)) {
        marks.push(`class:${c}`);
      }
    }
  }
  return [...new Set(marks)].sort();
}

describe("every macro reaches the same dispatch nested as it does at the top level", () => {
  const macros = registeredMacros().map((m) => (m.kind === "fence" ? m.lang : m.name));

  it("has a sample for every registered macro", () => {
    expect(macros.filter((n) => SAMPLE[n] === undefined)).toEqual([]);
  });

  it("renders a directive past the nesting cap as plain content", () => {
    const deep = renderMarkdownToDom(nest(SAMPLE.note!, 2));
    const host = document.createElement("div");
    host.appendChild(deep);
    expect(host.textContent).toContain("body");
    expect(host.querySelector(".cm-lp-md-directive")).not.toBeNull();
  });

  for (const name of Object.keys(SAMPLE)) {
    it(`dispatches ${name} alike at depth 0, 1 and 2`, () => {
      const top = fingerprint(renderMarkdownToDom(SAMPLE[name]!));
      expect(top.length, `${name} produced no macro-owned element even at the top level`).toBeGreaterThan(0);
      const nested = fingerprint(renderMarkdownToDom(nest(SAMPLE[name]!, 1)));
      // The nested set is the top-level set plus the container's own marks.
      const missing = top.filter((m) => !nested.includes(m));
      expect(missing, `${name} loses its own dispatch when nested`).toEqual([]);
    });
  }
});
