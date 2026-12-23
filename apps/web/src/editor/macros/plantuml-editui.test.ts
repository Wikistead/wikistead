// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import { plantumlMacro } from "./plantuml";
import { asMacroSource, type MacroContext } from "./registry";

// PlantUML's inline edit panel: a source editor plus a preview that shows the source as code, or
// the diagram when the host provides a renderer.
const ctx: MacroContext = { theme: "light" };

describe("plantuml inline editUI", () => {
  it("declares an inline editUI", () => {
    expect(plantumlMacro.editUI?.present).toBe("inline");
  });

  it("mounts a source editor and preview, commits on blur and cleans up on destroy", () => {
    // Per-keystroke preview updates are covered by the e2e spec macro-raw-vs-editui.spec.
    const container = document.createElement("div");
    const save = vi.fn();
    const ctrl = plantumlMacro.editUI!.mount(container, asMacroSource("@startuml\nA -> B\n@enduml"), ctx, save);
    const src = container.querySelector('[data-testid="plantuml-edit-src"]') as HTMLElement;
    expect(src).toBeTruthy();
    // The preview shows the source as text on mount.
    expect(container.querySelector('[data-testid="plantuml-edit-preview"] code')?.textContent).toBe("@startuml\nA -> B\n@enduml");
    expect(save).not.toHaveBeenCalled();

    src.dispatchEvent(new Event("blur"));
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith("@startuml\nA -> B\n@enduml");

    ctrl.destroy();
    expect(container.querySelector('[data-testid="plantuml-edit-src"]')).toBeNull();
  });

  it("renders the source preview as text, not HTML", () => {
    const container = document.createElement("div");
    const ctrl = plantumlMacro.editUI!.mount(container, asMacroSource("<img src=x onerror=alert(1)>"), ctx, vi.fn());
    const code = container.querySelector('[data-testid="plantuml-edit-preview"] code') as HTMLElement;
    expect(code.querySelector("img")).toBeNull();
    expect(code.textContent).toContain("<img");
    ctrl.destroy();
  });

  // With a host renderer the preview shows the diagram, like the read view. Otherwise it shows source.
  describe("host-mediated preview render", () => {
    const blob = () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }); // PNG magic
    const objectUrl = () => {
      // happy-dom may lack createObjectURL; stub both halves.
      URL.createObjectURL = vi.fn(() => "blob:plantuml-test") as unknown as typeof URL.createObjectURL;
      URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL;
    };

    it("renders the diagram in the preview when the host lends a renderer", async () => {
      objectUrl();
      const container = document.createElement("div");
      const renderDiagram = vi.fn(async () => blob());
      const ctrl = plantumlMacro.editUI!.mount(container, asMacroSource("@startuml\nA -> B\n@enduml"), ctx, vi.fn(), { renderDiagram });
      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="plantuml-edit-rendered"]')).toBeTruthy();
      });
      // The macro passes only its source and never sees the endpoint.
      expect(renderDiagram).toHaveBeenCalledWith("@startuml\nA -> B\n@enduml");
      expect(container.querySelector('[data-testid="plantuml-edit-preview"] code'), "source pre replaced by the image").toBeNull();
      ctrl.destroy();
    });

    it("keeps the source preview when the host renderer returns null", async () => {
      objectUrl();
      const container = document.createElement("div");
      const ctrl = plantumlMacro.editUI!.mount(container, asMacroSource("@startuml\nA -> B\n@enduml"), ctx, vi.fn(), { renderDiagram: async () => null });
      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="plantuml-edit-preview"] code')).toBeTruthy();
      });
      expect(container.querySelector('[data-testid="plantuml-edit-rendered"]')).toBeNull();
      ctrl.destroy();
    });

    it("shows the source preview without a host renderer", () => {
      const container = document.createElement("div");
      const ctrl = plantumlMacro.editUI!.mount(container, asMacroSource("@startuml\nA -> B\n@enduml"), ctx, vi.fn());
      expect(container.querySelector('[data-testid="plantuml-edit-preview"] code')?.textContent).toContain("@startuml");
      expect(container.querySelector('[data-testid="plantuml-edit-rendered"]')).toBeNull();
      ctrl.destroy();
    });

    it("ignores a render that finishes after destroy", async () => {
      objectUrl();
      const container = document.createElement("div");
      let resolve!: (b: Blob | null) => void;
      const ctrl = plantumlMacro.editUI!.mount(container, asMacroSource("@startuml\nA -> B\n@enduml"), ctx, vi.fn(), {
        renderDiagram: () => new Promise<Blob | null>((r) => { resolve = r; }),
      });
      ctrl.destroy();      // panel closed while the render is still in flight
      resolve(blob());     // …and it lands afterwards
      await Promise.resolve();
      expect(container.querySelector('[data-testid="plantuml-edit-rendered"]')).toBeNull();
    });
  });
});
