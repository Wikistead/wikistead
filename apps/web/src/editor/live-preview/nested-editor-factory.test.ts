// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { EditorState, EditorSelection, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { minimalSetup } from "codemirror";
import * as Y from "yjs";
import { buildLivePreviewExtensions } from "../editor-livepreview";
import { livePreview, displayMode, vimEnabled, blockEntry } from "./decorations";
import { macroEdit } from "./macro-edit";
import { mathField } from "./math";
import { listEditing } from "./list-edit";
import { deadLinks } from "./dead-links";
import { blockAnchors } from "./block-anchor";
import { blockDrag } from "./block-drag";
import "../macros"; // register macros so livePreview resolves fences/directives like the real surface

// buildLivePreviewExtensions builds the decoration/keymap layer for both the page editor and the
// nested slot island. The island must decorate like the page, share the same extension instances,
// and keep its own doc separate from the page Y.Text.

const islandLayer = (dm: "live" | "wysiwyg") => buildLivePreviewExtensions({}, { nested: true, vim: false, displayMode: dm });
// The page editor sets vim/displayMode through Compartments. Plain facets stand in for them here.
const outerExts = (dm: "live" | "wysiwyg") => [minimalSetup, vimEnabled.of(false), displayMode.of(dm), buildLivePreviewExtensions({}, { nested: false })];
const islandExts = (dm: "live" | "wysiwyg") => [minimalSetup, islandLayer(dm)];

const mk = (extensions: Extension, doc: string, caret: number) =>
  EditorState.create({ doc, selection: EditorSelection.cursor(caret), extensions });

// Comparable dump of livePreview's decorations and atomic ranges.
function dump(s: EditorState): string[] {
  const f = s.field(livePreview);
  const out: string[] = [];
  for (const set of [f.decorations, f.atomic]) {
    const it = set.iter();
    while (it.value) {
      const spec = (it.value as { spec?: { class?: string; widget?: unknown } }).spec ?? {};
      out.push(`${it.from}:${it.to}:${spec.class ?? ""}:${spec.widget ? "w" : ""}`);
      it.next();
    }
  }
  return out;
}

const DOC = "# Title\n\nsome *emphasis* text";
const AWAY = DOC.length; // caret on the last line, away from the heading
const ON = 1; // caret inside the heading marker

describe("nested-editor shared factory", () => {
  it("decorates the island like the page editor with the caret away", () => {
    const island = dump(mk(islandExts("live"), DOC, AWAY));
    const outer = dump(mk(outerExts("live"), DOC, AWAY));
    expect(island.length).toBeGreaterThan(0);
    expect(island).toEqual(outer);
  });

  it("reveals syntax in the island like the page editor with the caret on a heading", () => {
    const island = dump(mk(islandExts("live"), DOC, ON));
    const outer = dump(mk(outerExts("live"), DOC, ON));
    expect(island).toEqual(outer);
    // The caret position does change the result.
    expect(island).not.toEqual(dump(mk(islandExts("live"), DOC, AWAY)));
  });

  it("never reveals markers in WYSIWYG, as in the page editor", () => {
    const onCaret = dump(mk(islandExts("wysiwyg"), DOC, ON));
    const away = dump(mk(islandExts("wysiwyg"), DOC, AWAY));
    expect(onCaret).toEqual(away);
    expect(onCaret).toEqual(dump(mk(outerExts("wysiwyg"), DOC, ON)));
  });

  it("sets vim/displayMode as facets in the nested build", () => {
    const s = mk(islandExts("wysiwyg"), DOC, 0);
    expect(s.facet(displayMode)).toBe("wysiwyg");
    expect(s.facet(vimEnabled)).toBe(false);
  });

  it("shares extension instances with the page build but keeps block drag page-only", () => {
    const contains = (x: Extension, target: Extension): boolean =>
      x === target || (Array.isArray(x) && (x as Extension[]).some((e) => contains(e, target)));
    const nested = islandLayer("live");
    const outer = buildLivePreviewExtensions({}, { nested: false });
    for (const piece of [livePreview, macroEdit, mathField, listEditing, deadLinks, blockAnchors, blockEntry]) {
      expect(contains(nested, piece)).toBe(true);
      expect(contains(outer, piece)).toBe(true);
    }
    // Block reordering belongs to the page. Islands don't get it.
    expect(contains(nested, blockDrag)).toBe(false);
    expect(contains(outer, blockDrag)).toBe(true);
  });

  it("keeps a nested editor's doc separate from the page Y.Text", () => {
    const ydoc = new Y.Doc();
    const ytext = ydoc.getText("content");
    ytext.insert(0, "slot body");
    // The island starts from a string snapshot, as in mountSlotEditIsland.
    const view = new EditorView({ state: mk(islandExts("live"), ytext.toString(), 0) });
    ytext.insert(0, "REMOTE "); // a collaborator edits the page
    expect(view.state.doc.toString()).toBe("slot body");
    view.dispatch({ changes: { from: 0, insert: "typed " } }); // the user types in the island
    expect(ytext.toString()).toBe("REMOTE slot body"); // committed only on blur
    view.destroy();
  });
});
