// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { EditorState, EditorSelection } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import type { DecorationSet } from "@codemirror/view";
import { markdownExtension } from "../markdown-config";
import { livePreview, checkboxControl, displayMode } from "./decorations";

// Reading mode does not disable task checkboxes: it blocks prose editing, but toggling a task is
// allowed, as on the published view. A checkbox is disabled only when there is no edit permission.

const DOC = "- [ ] task\n\nprose";

// Returns the CheckboxWidget rendered for DOC, with the caret away from the marker.
function checkboxWidget(exts: Extension[]): { checked: boolean; disabled: boolean } | null {
  const state = EditorState.create({
    doc: DOC,
    selection: EditorSelection.cursor(DOC.length),
    extensions: [markdownExtension(), livePreview, ...exts],
  });
  const { decorations, atomic } = state.field(livePreview);
  let found: { checked: boolean; disabled: boolean } | null = null;
  for (const set of [decorations, atomic] as DecorationSet[]) {
    set.between(0, DOC.length, (_from, _to, deco) => {
      const w = (deco.spec as { widget?: unknown }).widget as { checked?: unknown; disabled?: unknown } | undefined;
      if (w && typeof w.checked === "boolean" && typeof w.disabled === "boolean") {
        found = w as { checked: boolean; disabled: boolean };
      }
    });
  }
  return found;
}

describe("task checkbox stays enabled in Reading display mode", () => {
  it("is enabled in Reading mode with edit permission", () => {
    const w = checkboxWidget([checkboxControl.of({ mode: "edit" }), displayMode.of("reading")]);
    expect(w).toBeTruthy();
    expect(w!.disabled).toBe(false);
  });

  it("is disabled in Reading mode without edit permission", () => {
    const w = checkboxWidget([displayMode.of("reading")]);
    expect(w).toBeTruthy();
    expect(w!.disabled).toBe(true);
  });

  it("is enabled in Live mode with edit permission", () => {
    const w = checkboxWidget([checkboxControl.of({ mode: "edit" }), displayMode.of("live")]);
    expect(w).toBeTruthy();
    expect(w!.disabled).toBe(false);
  });

  it("is enabled on the published view in any mode", () => {
    const w = checkboxWidget([checkboxControl.of({ mode: "view", onToggle: () => {} }), displayMode.of("reading")]);
    expect(w).toBeTruthy();
    expect(w!.disabled).toBe(false);
  });
});
