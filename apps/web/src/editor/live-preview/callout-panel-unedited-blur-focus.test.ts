// @vitest-environment happy-dom
// Leaving an unchanged callout body field must not focus the outer editor. This is `save`'s
// idempotent early return: nothing rebuilds, so an outer `view.focus()` there would jump focus to the
// outer .cm-content instead of the panel's next field. Checks for any transient focusin.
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
  return new EditorView({
    state: EditorState.create({
      doc: DOC,
      extensions: [minimalSetup, vimEnabled.of(false), displayMode.of("live"), buildLivePreviewExtensions({}, { nested: false })],
    }),
    parent: document.body,
  });
}

function bodyContentDOM(): HTMLElement {
  const el = document.querySelector('[data-testid="callout-edit-body"]');
  if (!(el instanceof HTMLElement)) throw new Error("callout body field not mounted");
  return el;
}

function labelInput(): HTMLElement {
  const el = document.querySelector('[data-testid="callout-edit-label"]');
  if (!(el instanceof HTMLElement)) throw new Error("callout label field not mounted");
  return el;
}

const desc = (el: EventTarget | null) => (el instanceof HTMLElement ? (el.getAttribute("data-testid") ?? el.className ?? el.tagName) : "null");

/** Same technique as callout-panel-blur-focus.test.ts: capture-phase focusin/focusout on `document`. */
function recordFocusEvents(): { events: { type: string; target: EventTarget | null }[]; stop: () => void } {
  const events: { type: string; target: EventTarget | null }[] = [];
  const handler = (e: FocusEvent) => events.push({ type: e.type, target: e.target });
  document.addEventListener("focusin", handler, true);
  document.addEventListener("focusout", handler, true);
  return { events, stop: () => { document.removeEventListener("focusin", handler, true); document.removeEventListener("focusout", handler, true); } };
}

describe("leaving an unedited callout field", () => {
  it("does not focus the outer editor, even briefly", () => {
    const view = mountOuter();
    view.dispatch({ effects: setMacroRenderActive.of({ from: 0, to: view.state.doc.length, raw: false }) });
    const body = bodyContentDOM();
    body.focus();
    expect(document.activeElement).toBe(body);
    const label = labelInput();
    const rec = recordFocusEvents();
    // No edit, so `save` takes the idempotent early return.
    label.focus(); // blurs `body` with no change
    rec.stop();
    const outerFocusIns = rec.events.filter((e) => e.type === "focusin" && e.target === view.contentDOM);
    expect(outerFocusIns, `outer contentDOM gained focus; trace: ${rec.events.map((e) => `${e.type}:${desc(e.target)}`).join(", ")}`).toEqual([]);
    view.destroy();
  });
});
