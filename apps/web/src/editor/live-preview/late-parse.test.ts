// @vitest-environment happy-dom
// A slow machine or a long page leaves the parse unfinished at mount. The parser then catches up with no
// doc, selection or viewport change, and everything drawn from the tree has to follow.
import { describe, it, expect, afterEach } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { forceParsing, syntaxTree } from "@codemirror/language";
import { withExpiredParseBudget } from "../../test/parse-budget";
import { markdownExtension } from "../markdown-config";
import { deadLinks } from "./dead-links";
import { linkStatusResolver, livePreview, memberStatusResolver } from "./decorations";
import { headingAnchors } from "./heading-anchor";
import { mathField } from "./math";
import { mentionStatus } from "./mention-status";
import { titleLinkDecorations, titleLinkSource } from "./title-links-deco";

const views: EditorView[] = [];
afterEach(() => { for (const v of views.splice(0)) v.destroy(); });

// Everything under test sits below the first block, which is all an expired parse reads.
const DOC = [
  "intro",
  "",
  "## Later heading",
  "",
  "see [gone](/p/gone) and [@Ghost](/members/11111111-1111-4111-8111-111111111111)",
  "",
  "`$x$` is code",
  "",
  "[Named page](https://example.com) and Named page",
  "",
].join("\n");

async function mountLate(): Promise<EditorView> {
  const view = withExpiredParseBudget(() => new EditorView({
    state: EditorState.create({
      doc: DOC,
      extensions: [
        markdownExtension(),
        livePreview,
        mathField,
        headingAnchors,
        linkStatusResolver.of(async (ids) => new Set<string>()),
        deadLinks,
        memberStatusResolver.of(async (ids) => ({ live: new Set<string>(), canView: null })),
        mentionStatus,
        titleLinkSource.of({ dict: [{ title: "Named page", pageId: "named" }], opts: { firstPerPage: false }, navigate: () => {} }),
        titleLinkDecorations(),
      ],
    }),
    parent: document.body,
  }));
  views.push(view);
  await new Promise((r) => setTimeout(r, 0)); // the resolvers answer before the parse does
  return view;
}

const count = (view: EditorView, selector: string) => view.dom.querySelectorAll(selector).length;
const finishParsing = (view: EditorView) => forceParsing(view, view.state.doc.length);

describe("decorations after a late parse", () => {
  it("starts from a partial tree", async () => {
    const view = await mountLate();
    expect(syntaxTree(view.state).length).toBeLessThan(DOC.length);
  });

  it("draws the heading anchor", async () => {
    const view = await mountLate();
    finishParsing(view);
    expect(count(view, ".cm-lp-heading-anchor")).toBe(1);
  });

  it("leaves a dollar span inside code as text", async () => {
    const view = await mountLate();
    finishParsing(view);
    expect(count(view, ".cm-lp-math")).toBe(0);
  });

  it("marks a dead link", async () => {
    const view = await mountLate();
    finishParsing(view);
    await new Promise((r) => setTimeout(r, 0));
    expect(count(view, ".cm-lp-link-dead")).toBeGreaterThan(0);
  });

  it("marks a mention of a former member", async () => {
    const view = await mountLate();
    finishParsing(view);
    await new Promise((r) => setTimeout(r, 0));
    expect(count(view, ".cm-lp-mention-inert")).toBeGreaterThan(0);
  });

  it("takes the title link off text that is already a link", async () => {
    const view = await mountLate();
    finishParsing(view);
    expect(count(view, ".cm-lp-title-link")).toBe(1);
  });
});
