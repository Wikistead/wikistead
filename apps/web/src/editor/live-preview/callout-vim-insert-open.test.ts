// @vitest-environment happy-dom
// Callout and details panels open in vim insert mode. Otherwise the first Escape would only leave
// insert mode and look like nothing happened, and the second would close the panel. Only the
// kind:"markdown" surface does this. mermaid/plantuml source panes still open in normal mode.
import { describe, it, expect, afterEach } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { minimalSetup } from "codemirror";
import { getCM } from "@replit/codemirror-vim";
import { buildLivePreviewExtensions } from "../editor-livepreview";
import { vimEnabled, displayMode } from "./decorations";
import { setMacroRenderActive } from "./macro-edit";
import "../macros"; // register macros (callout, layout-directives, mermaid) so live preview resolves them

function mountOuter(doc: string, vim: boolean): EditorView {
  return new EditorView({
    state: EditorState.create({
      doc,
      extensions: [minimalSetup, vimEnabled.of(vim), displayMode.of("live"), buildLivePreviewExtensions({}, { nested: false })],
    }),
    parent: document.body,
  });
}

function openPanel(view: EditorView, to: number) {
  view.dispatch({ effects: setMacroRenderActive.of({ from: 0, to, raw: false }) });
}

function findByTestId(testid: string): HTMLElement {
  const el = document.querySelector(`[data-testid="${testid}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`${testid} not mounted`);
  return el;
}

/** true / false / undefined (vim not attached to this island at all). */
function insertMode(el: HTMLElement): boolean | undefined {
  const cmView = EditorView.findFromDOM(el);
  if (!cmView) throw new Error("could not find the nested CM view");
  return getCM(cmView)?.state.vim?.insertMode;
}

// Destroying the outer view does not always remove a nested editor from `document`, so a stale
// element from a previous test could answer the next query. Each test gets a clean document.
afterEach(() => { document.body.replaceChildren(); });

describe("panel-type editUI (callout/details) opens in vim insert mode", () => {
  it("opens a callout body in insert mode when vim is on", () => {
    const view = mountOuter(":::note\nbody text\n:::", true);
    openPanel(view, view.state.doc.length);
    expect(insertMode(findByTestId("callout-edit-body"))).toBe(true);
    view.destroy();
  });

  it("opens a details body in insert mode when vim is on", () => {
    const view = mountOuter(":::details\nsummary text\n---\nbody text\n:::", true);
    openPanel(view, view.state.doc.length);
    expect(insertMode(findByTestId("details-edit-body"))).toBe(true);
    view.destroy();
  });

  it("has no vim state when vim is off", () => {
    const view = mountOuter(":::note\nbody text\n:::", false);
    openPanel(view, view.state.doc.length);
    expect(insertMode(findByTestId("callout-edit-body"))).toBeUndefined();
    view.destroy();
  });

  // Forcing insert in mountSourceEditor itself would also affect code source panes.
  it("still opens a mermaid source pane in normal mode", () => {
    const view = mountOuter("```mermaid\ngraph TD\nA-->B\n```", true);
    openPanel(view, view.state.doc.length);
    expect(insertMode(findByTestId("mermaid-edit-src"))).toBe(false);
    view.destroy();
  });
});
