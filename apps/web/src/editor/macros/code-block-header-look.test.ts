// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import type { DecorationSet } from "@codemirror/view";
import "./index";
import { buildFenceHeader, renderMarkdownToDom } from "./md-render";
import { codeLanguageName } from "./code-lang-names";
import { markdownExtension } from "../markdown-config";
import { livePreview } from "../live-preview/decorations";

// The code block is one card with a header bar inside it: the filename or the language's display
// name, and the copy button on the right.

describe("labels the code block header", () => {
  it("names the language in its readable casing, falling back to the raw tag in lowercase", () => {
    expect(codeLanguageName("ts")).toBe("TypeScript");
    expect(codeLanguageName("Python")).toBe("Python");
    expect(codeLanguageName("sh")).toBe("Shell");
    expect(codeLanguageName("COBOL")).toBe("cobol");
    expect(codeLanguageName("")).toBe("");
  });

  it("shows the filename instead of the language when the fence names one", () => {
    const row = buildFenceHeader({ lang: "ts", title: "app.ts", code: "x", canCopy: true });
    expect(row.querySelector(".cm-lp-code-title")?.textContent).toBe("app.ts");
    expect(row.querySelector(".cm-lp-code-lang")).toBeNull();
  });

  it("shows the readable language name when there is no filename", () => {
    const row = buildFenceHeader({ lang: "py", code: "x", canCopy: true });
    expect(row.querySelector(".cm-lp-code-lang")?.textContent).toBe("Python");
    expect(row.classList.contains("cm-lp-code-header-bare")).toBe(false);
  });

  it("shows no label but keeps the copy button when there is no info string", () => {
    const row = buildFenceHeader({ lang: "", code: "x", canCopy: true });
    expect(row.querySelector(".cm-lp-code-tab")).toBeNull();
    expect(row.classList.contains("cm-lp-code-header-bare")).toBe(true);
    expect(row.querySelector(".cm-lp-code-copy")).not.toBeNull();
  });

  it("gives the copy button a tooltip", () => {
    const btn = buildFenceHeader({ lang: "ts", code: "x", canCopy: true }).querySelector<HTMLElement>(".cm-lp-code-copy")!;
    expect(btn.dataset.tip).toBeTruthy();
    expect(btn.getAttribute("aria-label")).toBe(btn.dataset.tip);
  });

  it("puts the header inside the card, above the code, in the static render", () => {
    const host = document.createElement("div");
    host.appendChild(renderMarkdownToDom("```ts\nconst x = 1;\n```"));
    const card = host.querySelector(".cm-lp-fence-card")!;
    expect(card.firstElementChild?.classList.contains("cm-lp-code-header")).toBe(true);
    expect(card.querySelector(".cm-lp-code-lang")?.textContent).toBe("TypeScript");
    expect(card.querySelector("pre")).not.toBeNull();
  });
});

describe("styles the code block header's editing surface", () => {
  // The caret sits in the trailing prose so no fence is revealed.
  const DOC = "```ts title=\"app.ts\"\nconst a = 1;\nconst b = 2;\n```\n\n```\nplain\n```\n\n```py\nprint(1)\n```\n\nend";
  const lineClasses = () => {
    const state = EditorState.create({ doc: DOC, selection: EditorSelection.cursor(DOC.length), extensions: [markdownExtension(), livePreview] });
    const out = new Map<number, string>();
    (state.field(livePreview).decorations as DecorationSet).between(0, DOC.length, (from, _to, deco) => {
      const cls = (deco.spec as { attributes?: { class?: string } }).attributes?.class;
      if (cls) out.set(state.doc.lineAt(from).number, `${out.get(state.doc.lineAt(from).number) ?? ""} ${cls}`.trim());
    });
    return out;
  };

  it("uses the opening line as the header bar, or a bare strip without an info string", () => {
    const c = lineClasses();
    expect(c.get(1)).toMatch(/cm-lp-code-head\b/);
    expect(c.get(1)).not.toMatch(/cm-lp-code-head-bare/);
    expect(c.get(6)).toMatch(/cm-lp-code-head-bare/);
    expect(c.get(10)).toMatch(/cm-lp-code-head\b/);
  });

  it("gives the first code line the top inset and closes the box on the last", () => {
    const c = lineClasses();
    expect(c.get(2)).toMatch(/cm-lp-code-first\b/);
    expect(c.get(3)).toMatch(/cm-lp-code-last/);
    expect(c.get(7)).toMatch(/cm-lp-code-first-bare/);
  });
});
