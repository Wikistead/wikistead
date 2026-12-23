// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import { mermaidMacro } from "./mermaid";
import { asMacroSource, type MacroContext } from "../../../editor/macros/registry";

// mermaid's inline editUI (source pane plus live preview): the mount/save contract, without the
// async mermaid render.
const ctx: MacroContext = { theme: "light" };

describe("mermaid inline editUI", () => {
  it("declares an inline editUI", () => {
    expect(mermaidMacro.editUI?.present).toBe("inline");
  });

  it("mounts a seeded source pane, saves on blur only, and cleans up on destroy", () => {
    // Typing is covered in a real browser by macro-raw-vs-editui.spec.
    const container = document.createElement("div");
    const save = vi.fn();
    const ctrl = mermaidMacro.editUI!.mount(container, asMacroSource("graph TD; A-->B"), ctx, save);
    const src = container.querySelector('[data-testid="mermaid-edit-src"]') as HTMLElement;
    expect(src).toBeTruthy();
    expect(save).not.toHaveBeenCalled(); // nothing committed on mount

    src.dispatchEvent(new Event("blur")); // blur commits the current source to Y.Text (offset-invariant save)
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith("graph TD; A-->B"); // the seeded source (read from the CM6 doc state)

    ctrl.destroy(); // teardown removes the editor DOM
    expect(container.querySelector('[data-testid="mermaid-edit-src"]')).toBeNull();
  });
});
