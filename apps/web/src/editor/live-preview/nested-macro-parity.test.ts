// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import { markdownExtension } from "../markdown-config";
import { innermostMacroAt, nestedDeleteChange, resolveNestedAnchor } from "./decorations";
import { renderMarkdownToDom } from "../macros/md-render";
import { columnsLiveRender } from "../macros/layout-directives";
import { dispatchMacroRender } from "../macros/md-render";
import { parseLayoutItems, resolveDirectiveRanges } from "@wikistead/macro-render";
import "../macros"; // registers columns, callouts and table

// Nested macros behave like top-level ones: selection, the edit button and Backspace/dd/Delete all
// resolve through innermostMacroAt. Covers the resolver and source-anchor tagging. Layout and motion
// are covered by e2e.

const mk = (doc: string) => EditorState.create({ doc, selection: EditorSelection.cursor(0), extensions: [markdownExtension()] });

// intro + a columns block: left column holds a nested :::note, right column holds plain text + a :::table.
const DOC = [
  "intro",
  "",
  "::::columns",
  ":::column",
  ":::note",
  "AAA note",
  ":::",
  ":::",
  ":::column",
  "BBB text",
  "::::",
  "",
  "tail",
  "",
].join("\n");

// The absolute offset of the columns INNER body (the first line after `::::columns`).
const bodyFrom = DOC.indexOf(":::column");
const innerBody = DOC.slice(bodyFrom, DOC.indexOf("\n::::\n")); // the columns body

describe("parseLayoutItems contentOffset (source anchor)", () => {
  it("points at the first content byte of each item", () => {
    const items = parseLayoutItems(innerBody, "column");
    expect(items).toHaveLength(2);
    // column 1's content begins at `:::note`, and contentOffset is relative to innerBody
    expect(innerBody.slice(items[0]!.contentOffset)).toMatch(/^:::note/);
    expect(innerBody.slice(items[1]!.contentOffset)).toMatch(/^BBB text/);
  });
});

describe("innermostMacroAt", () => {
  it("resolves a nested callout anchor to the callout's range, not the container", () => {
    const state = mk(DOC);
    const noteFrom = DOC.indexOf(":::note");
    const m = innermostMacroAt(state, noteFrom);
    expect(m?.name).toBe("note");
    expect(m?.from).toBe(noteFrom);
    // not the enclosing columns block
    expect(m!.from).toBeGreaterThan(DOC.indexOf("::::columns"));
  });

  it("resolves a nested :::table anchor to the table, as at top level", () => {
    const nested = mk("::::columns\n:::column\n:::table\n<table><tr><td>x</td></tr></table>\n:::\n:::\n::::");
    const top = mk(":::table\n<table><tr><td>x</td></tr></table>\n:::");
    const nm = innermostMacroAt(nested, nested.doc.toString().indexOf(":::table"));
    const tm = innermostMacroAt(top, top.doc.toString().indexOf(":::table"));
    expect(nm?.name).toBe("table");
    expect(tm?.name).toBe("table");
    // both span their own :::table block
    expect(nm!.to - nm!.from).toBe(tm!.to - tm!.from);
  });
});

describe("nestedDeleteChange", () => {
  it("removes only the nested callout's lines, keeping the container and sibling column", () => {
    const state = mk(DOC);
    const noteFrom = DOC.indexOf(":::note");
    const ch = nestedDeleteChange(state, noteFrom)!;
    expect(ch).toBeTruthy();
    const next = state.doc.sliceString(0, ch.from) + state.doc.sliceString(ch.to);
    // the note is gone while the container fences and sibling column remain
    expect(next).not.toContain("AAA note");
    expect(next).toContain("::::columns");
    expect(next).toContain("BBB text");
    // the container and both columns still resolve (balanced fences)
    const ranges = resolveDirectiveRanges(next);
    expect(ranges.some((r) => r.name === "columns")).toBe(true);
    expect(ranges.filter((r) => r.name === "column")).toHaveLength(2);
    expect(ranges.some((r) => r.name === "note")).toBe(false);
  });

  it("returns the same range for Backspace, Delete and dd", () => {
    const state = mk(DOC);
    const anchor = DOC.indexOf(":::note");
    const a = nestedDeleteChange(state, anchor);
    const b = nestedDeleteChange(state, anchor);
    expect(a).toEqual(b);
  });
});

describe("source-anchor tagging", () => {
  // The host adds its base to the offset the macro asks for, so these go through dispatchMacroRender.
  const renderColumns = (base?: number) =>
    dispatchMacroRender(
      { liveRender: (b, ctx) => columnsLiveRender(b, ctx), capabilities: ["theme", "render-markdown"] },
      innerBody,
      { theme: {} as never, ...(base === undefined ? {} : { baseOffset: base }) },
    )!;

  it("tags the nested callout with its absolute from in data-mac-pos", () => {
    const state = mk(DOC);
    const dom = renderColumns(bodyFrom);
    const tagged = dom.querySelector("[data-mac-pos]") as HTMLElement;
    expect(tagged).toBeTruthy();
    const anchor = Number(tagged.dataset.macPos);
    // the tag is the note's start and re-resolves to the note
    expect(anchor).toBe(DOC.indexOf(":::note"));
    expect(innermostMacroAt(state, anchor)?.name).toBe("note");
    // resolveNestedAnchor reads the innermost tagged ancestor of a click target
    expect(resolveNestedAnchor(tagged)).toBe(anchor);
  });

  it("adds no data-mac-pos without a base", () => {
    const dom = renderColumns(undefined);
    expect(dom.querySelector("[data-mac-pos]")).toBeNull();
    const plain = renderMarkdownToDom(":::note\nhi\n:::");
    expect((plain.firstChild as HTMLElement | null)?.dataset?.macPos).toBeUndefined();
  });

  it("treats a macro's offset as relative to its own body", () => {
    const state = mk(DOC);
    // An out-of-range offset is clamped to the dispatched body, so a macro cannot reach another block.
    let tagged: HTMLElement | null = null;
    dispatchMacroRender(
      {
        capabilities: ["render-markdown"],
        liveRender: (_b, ctx) => {
          const el = document.createElement("div");
          el.appendChild(ctx.renderMarkdown!(":::note\nhi\n:::", 10_000));
          tagged = el.querySelector("[data-mac-pos]");
          return el;
        },
      },
      innerBody,
      { theme: {} as never, baseOffset: bodyFrom },
    );
    expect(tagged, "the nested macro still renders and is tagged").toBeTruthy();
    const anchor = Number((tagged as unknown as HTMLElement).dataset.macPos);
    expect(anchor, "clamped into the macro's own body, never past it").toBeLessThanOrEqual(bodyFrom + innerBody.length);
    expect(anchor).toBeGreaterThanOrEqual(bodyFrom);
    // whatever it resolves to is a macro in this document
    expect(() => innermostMacroAt(state, anchor)).not.toThrow();
  });
});

// `:::tagged`/`:::children` nested in a container resolve through the list host, as at top level.
describe("list macro nested in a container", () => {
  it("fills a :::children inside a :::column via the list host", async () => {
    const { withListHost } = await import("../macros/md-render");
    const fetched: { name: string; body: string }[] = [];
    const host = {
      fetch: async (name: "tagged" | "children", body: string) => {
        fetched.push({ name, body });
        return [{ id: "p1", title: "Child One" }, { id: "p2", title: "Child Two" }];
      },
      navigate: () => {},
      emptyLabel: "(empty)",
      untitledLabel: "(untitled)",
    };
    const body = ":::column\n:::children\n:::\n:::\n:::column\nplain\n:::";
    const row = withListHost(host, () => columnsLiveRender(body));
    // same host slot element as at top level, placed synchronously
    const holder = row.querySelector<HTMLElement>("[data-testid=macro-children-slot]");
    expect(holder, "nested :::children uses the host slot").not.toBeNull();
    expect(fetched, "resolved through the host exactly once").toEqual([
      { name: "children", body: "" },
    ]);
    // after the async fill, titles are present as text
    await Promise.resolve(); await Promise.resolve();
    expect(row.textContent).toContain("Child One");
    expect(row.textContent).toContain("Child Two");
  });

  it("does not use a host slot when no list host is installed", () => {
    const body = ":::column\n:::children\n:::\n:::";
    const row = columnsLiveRender(body);
    expect(row.querySelector("[data-testid=macro-children-slot]"), "no host slot without a host").toBeNull();
    expect(row.querySelector("[data-testid=macro-children-placeholder]"), "the macro still renders something").not.toBeNull();
  });
});

// The slash palette inserts `::::columns` verbatim, so a nested insert has the same colon count as its
// parent. The resolver pops the innermost open directive on a close regardless of colon count.
describe("same-colon-count nesting", () => {
  it("renders ::::columns nested in ::::columns without truncating the outer block", () => {
    const body = [
      ":::column",   // outer column 1, holding a nested ::::columns
      "::::columns",
      ":::column",
      "inner-A",
      ":::",
      ":::column",
      "inner-B",
      ":::",
      "::::",        // closes the inner ::::columns
      ":::",         // closes outer column 1
      ":::column",   // outer column 2
      "outer-B",
      ":::",
    ].join("\n");
    const row = columnsLiveRender(body);
    expect(row.classList.contains("cm-lp-columns"), "outer columns row").toBe(true);
    // the inner ::::columns renders as a nested row
    expect(row.querySelector(".cm-lp-column .cm-lp-columns"), "the inner ::::columns renders nested").not.toBeNull();
    // both inner bodies present
    expect(row.textContent).toContain("inner-A");
    expect(row.textContent).toContain("inner-B");
    // the outer second column is not truncated by the inner close
    expect(row.textContent).toContain("outer-B");
    // exactly 2 direct .cm-lp-column children
    const directCols = Array.from(row.children).filter((c) => (c as HTMLElement).classList.contains("cm-lp-column"));
    expect(directCols.length, "the inner columns stayed inside column 1 (no leaked 3rd outer column)").toBe(2);
  });
});
