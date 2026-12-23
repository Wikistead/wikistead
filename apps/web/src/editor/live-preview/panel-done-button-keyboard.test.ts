// @vitest-environment happy-dom
// The panel Done button responds to keyboard activation (`click` from Enter/Space), and a real mouse
// click (mousedown then click) runs exit() only once. Uses a real EditorView with a callout panel.
import { describe, it, expect } from "vitest";
import { EditorState, StateEffect, type TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { minimalSetup } from "codemirror";
import { buildLivePreviewExtensions } from "../editor-livepreview";
import { vimEnabled, displayMode } from "./decorations";
import { setMacroRenderActive, macroRenderActiveField } from "./macro-edit";
import "../macros"; // registers the callout macro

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

// Counts dispatches of the panel's exit effect (clearing render-active).
function countExitDispatches(view: EditorView): { count: number } {
  const counter = { count: 0 };
  const orig = view.dispatch.bind(view);
  view.dispatch = ((...args: unknown[]) => {
    for (const spec of args as (TransactionSpec | { effects?: StateEffect<unknown> | readonly StateEffect<unknown>[] })[]) {
      const effects = spec && typeof spec === "object" && "effects" in spec ? spec.effects : undefined;
      if (!effects) continue;
      const arr = Array.isArray(effects) ? effects : [effects];
      for (const eff of arr) {
        if (eff instanceof StateEffect && eff.is(setMacroRenderActive) && eff.value === null) counter.count++;
      }
    }
    return (orig as any)(...args);
  }) as typeof view.dispatch;
  return counter;
}

describe("panel Done button keyboard activation", () => {
  it("closes the panel on a `click` (what Enter/Space fire)", () => {
    const view = mountOuter();
    const done = byTestId("editui-done");
    done.focus();
    expect(view.state.field(macroRenderActiveField, false), "the panel starts open").toBeTruthy();
    done.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(view.state.field(macroRenderActiveField, false), "a click (Enter/Space) on Done must close the panel").toBeFalsy();
    view.destroy();
  });

  it("runs the exit effect once for a mousedown followed by click", () => {
    const view = mountOuter();
    const done = byTestId("editui-done");
    const counter = countExitDispatches(view);
    done.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    done.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(counter.count, "mousedown + click is one action and exits once").toBe(1);
    view.destroy();
  });
});
