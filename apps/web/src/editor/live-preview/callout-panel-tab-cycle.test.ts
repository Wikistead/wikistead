// @vitest-environment happy-dom
// Tab cycles within a panel editUI. The callout panel opens with focus on the body, the second-to-last
// stop, so without wrapping the chips and header would only be reachable with Shift+Tab. The wrap is
// generic (EditableEditUIWidget.toDOM in decorations.ts).
import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { minimalSetup } from "codemirror";
import { buildLivePreviewExtensions } from "../editor-livepreview";
import { vimEnabled, displayMode } from "./decorations";
import { setMacroRenderActive } from "./macro-edit";
import "../macros"; // register macros (callout) so livePreview resolves the directive like the real surface

const DOC = ":::note\nsome body text\n:::";

function mountOuter(): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc: DOC,
      extensions: [minimalSetup, vimEnabled.of(false), displayMode.of("live"), buildLivePreviewExtensions({}, { nested: false })],
    }),
    parent: document.body,
  });
  view.dispatch({ effects: setMacroRenderActive.of({ from: 0, to: view.state.doc.length, raw: false }) });
  return view;
}

function byTestId(id: string): HTMLElement {
  const el = document.querySelector(`[data-testid="${id}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`${id} not mounted`);
  return el;
}

function tab(el: HTMLElement, shift: boolean): void {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: shift, bubbles: true, cancelable: true }));
}

describe("panel editUI Tab cycling", () => {
  it("wraps Tab from Done to the first type chip", () => {
    const view = mountOuter();
    const done = byTestId("editui-done");
    const firstChip = byTestId("callout-edit-type-note"); // note renders first in CALLOUT_TYPES order
    done.focus();
    expect(document.activeElement).toBe(done);
    tab(done, false);
    expect(document.activeElement, "Tab off Done must land on the panel's own first chip, not leave the panel").toBe(firstChip);
    view.destroy();
  });

  it("wraps Shift+Tab from the first chip to Done", () => {
    const view = mountOuter();
    const done = byTestId("editui-done");
    const firstChip = byTestId("callout-edit-type-note");
    firstChip.focus();
    expect(document.activeElement).toBe(firstChip);
    tab(firstChip, true);
    expect(document.activeElement, "Shift+Tab off the first chip must land on Done").toBe(done);
    view.destroy();
  });

  it("leaves Tab in the middle of the panel alone", () => {
    // The label field is neither first nor last, so Tab must not be prevented.
    const view = mountOuter();
    const label = byTestId("callout-edit-label");
    label.focus();
    const e = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    label.dispatchEvent(e);
    expect(e.defaultPrevented, "a Tab that is not at either boundary must not be preventDefault()'d").toBe(false);
    view.destroy();
  });

  it("keeps wrapping after the chip row is rebuilt", () => {
    // renderTypes() replaces every chip, so a first/last element cached at mount would go stale.
    const view = mountOuter();
    const dangerChip = byTestId("callout-edit-type-danger");
    dangerChip.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    // The type change may rebuild the whole widget, so look everything up again.
    const done = byTestId("editui-done");
    const newFirstChip = byTestId("callout-edit-type-note"); // note is still rendered first
    done.focus();
    tab(done, false);
    expect(document.activeElement, "wraps to the freshly rebuilt first chip, not a stale reference").toBe(newFirstChip);
    view.destroy();
  });
});
