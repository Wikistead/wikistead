// @vitest-environment happy-dom
// Leaving an edited callout body must not move focus to the outer editor. The commit rebuilds the
// widget and the editUI refocuses its own surface on a timer, so an outer `view.focus()` in `save` would
// briefly land on the outer .cm-content. happy-dom's final activeElement differs from browsers, so the
// test asserts that the outer contentDOM never receives focusin.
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

/** Opens the callout's editUI panel (the same explicit-entry path Ctrl+Enter/the ✎ pill takes). */
function openPanel(view: EditorView) {
  view.dispatch({ effects: setMacroRenderActive.of({ from: 0, to: view.state.doc.length, raw: false }) });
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

const desc = (el: EventTarget | null) => el instanceof HTMLElement ? (el.getAttribute("data-testid") ?? el.className ?? el.tagName) : "null";

/** Records every focusin/focusout on `document` (capture phase). */
function recordFocusEvents(): { events: { type: string; target: EventTarget | null }[]; stop: () => void } {
  const events: { type: string; target: EventTarget | null }[] = [];
  const handler = (e: FocusEvent) => events.push({ type: e.type, target: e.target });
  document.addEventListener("focusin", handler, true);
  document.addEventListener("focusout", handler, true);
  return { events, stop: () => { document.removeEventListener("focusin", handler, true); document.removeEventListener("focusout", handler, true); } };
}

describe("blur-commit inside the callout panel", () => {
  it("mounts the nested CodeMirror body surface, not the textarea fallback", () => {
    const view = mountOuter();
    openPanel(view);
    // A .cm-content element means editEnv.mountSurface is wired.
    expect(bodyContentDOM().classList.contains("cm-content")).toBe(true);
    view.destroy();
  });

  it("does not focus the outer editor when an edited body field blurs", () => {
    const view = mountOuter();
    openPanel(view);
    const body = bodyContentDOM();
    body.focus();
    expect(document.activeElement).toBe(body);
    const label = labelInput();
    // happy-dom does not turn keydowns into CM input, so dispatch the edit on the inner view. A real
    // change is needed. An unchanged body takes the idempotent path and never rebuilds.
    const cmView = EditorView.findFromDOM(body);
    if (!cmView) throw new Error("could not find the nested CM view for the callout body");
    cmView.dispatch({ changes: { from: cmView.state.doc.length, insert: "!" } });
    const rec = recordFocusEvents();
    label.focus(); // blurs `body`, which commits
    rec.stop();
    const outerFocusIns = rec.events.filter((e) => e.type === "focusin" && e.target === view.contentDOM);
    expect(outerFocusIns, `outer contentDOM gained focus; trace: ${rec.events.map((e) => `${e.type}:${desc(e.target)}`).join(", ")}`).toEqual([]);
    expect(document.activeElement).not.toBe(view.contentDOM);
    view.destroy();
  });
});
