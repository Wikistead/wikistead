// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { renderMarkdownToDom } from "./md-render";
import { registeredMacros } from "./registry";
import "./index"; // register every first-party macro

// Macros must render the same inside a layout container as at top level.
const wrap = (body: string) => `::::columns\n:::column\n${body}\n:::\n:::column\nright\n:::\n::::\n`;

function render(md: string): HTMLElement {
  const host = document.createElement("div");
  host.appendChild(renderMarkdownToDom(md));
  return host;
}

// A macro is "rendered" when its own container class (directive) or a macro widget (fence) is in the DOM.
function rendersAt(sample: string, marker: string): boolean {
  return render(sample).querySelector(marker) !== null;
}

// One sample per macro whose output does not need a host. Async macros (mermaid, plantuml,
// excalidraw) need a resolver and are covered by e2e tests.
const CASES: { name: string; source: string; marker: string }[] = [
  { name: "note callout", source: ":::note\nbody\n:::", marker: ".cm-lp-callout, [data-testid^=macro-note], .cm-lp-callout-note" },
  { name: "warning callout", source: ":::warning\nbody\n:::", marker: ".cm-lp-callout, [data-testid^=macro-warning], .cm-lp-callout-warning" },
  { name: "details", source: ":::details[More]\nhidden\n:::", marker: "details, .cm-lp-details" },
  { name: "info callout", source: ":::info\nbody\n:::", marker: ".cm-lp-callout, [data-testid^=macro-info], .cm-lp-callout-info" },
  { name: "table macro", source: ":::table\n<table><tr><td>a</td></tr></table>\n:::", marker: "table" },
  { name: "code fence", source: "```ts\nconst x = 1;\n```", marker: "pre, code, .cm-lp-fence-card" },
];

describe("every macro renders the same at depth 1 as at top level", () => {
  for (const { name, source, marker } of CASES) {
    it(`${name} renders both standalone and nested`, () => {
      const top = rendersAt(source, marker);
      expect(top, `${name} renders standalone`).toBe(true);
      const nested = rendersAt(wrap(source), marker);
      expect(nested, `${name} renders inside a layout container`).toBe(true);
    });
  }

  it("covers every registered directive macro", () => {
    const directiveNames = registeredMacros()
      .filter((m) => m.kind === "directive")
      .map((m) => (m as { name: string }).name);
    // Layout containers hold other macros and are not nested content themselves.
    const containers = new Set(["columns", "column", "tabs", "tab"]);
    // Resolved by the host, which this renderer does not have, so it shows a placeholder.
    const hostResolved = new Set(["excalidraw", "embed-page", "embed-external"]);
    const dataDriven = new Set(["tagged", "children", "todo", "query", "backlinks"]);
    const covered = new Set(["note", "warning", "info", "tip", "danger", "details", "table"]);
    const uncovered = directiveNames.filter(
      (n) => !containers.has(n) && !hostResolved.has(n) && !dataDriven.has(n) && !covered.has(n),
    );
    expect(uncovered, `add these to CASES or an exclusion: ${uncovered.join(", ")}`).toEqual([]);
  });
});
