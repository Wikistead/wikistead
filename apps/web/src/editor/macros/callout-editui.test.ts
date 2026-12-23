// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import i18n from "../../i18n";
import { calloutMacros } from "./callout";
import { asMacroSource, type MacroContext } from "./registry";

// Callout inline editor: type chips, header input and body textarea. It is block-scoped so changing
// the type can rebuild the whole `:::type[label]…:::` directive.
const ctx: MacroContext = { theme: "light" };
const infoCallout = calloutMacros.find((m) => m.name === "info")!;

describe("callout inline editUI", () => {
  it("declares a block-scoped inline editUI", () => {
    expect(infoCallout.editUI?.present).toBe("inline");
    expect(infoCallout.editUI?.sourceScope).toBe("block"); // needs the whole block to change the type
  });

  it("seeds type, label and body from the source and rebuilds it on a type change", () => {
    const container = document.createElement("div");
    const save = vi.fn();
    const src = asMacroSource(":::info[Heads up]\nbody line 1\nbody line 2\n:::");
    const ctrl = infoCallout.editUI!.mount(container, src, ctx, save);

    // The type field is a row of chips, and the current one has aria-pressed=true and the -on class.
    const infoChip = container.querySelector('[data-testid="callout-edit-type-info"]') as HTMLButtonElement;
    const labelIn = container.querySelector('[data-testid="callout-edit-label"]') as HTMLInputElement;
    const bodyTa = container.querySelector('[data-testid="callout-edit-body"]') as HTMLTextAreaElement;
    expect(infoChip.getAttribute("aria-pressed")).toBe("true"); // seeded from :::info
    expect(infoChip.classList.contains("cm-lp-callout-type-opt-on")).toBe(true);
    expect(infoChip.classList.contains("cm-lp-callout-info")).toBe(true); // variant colour/icon class
    expect(infoChip.querySelector(".cm-lp-callout-type-opt-icon")).not.toBeNull(); // mask-image icon span
    expect(labelIn.value).toBe("Heads up");
    expect(bodyTa.value).toBe("body line 1\nbody line 2");

    // another type chip rebuilds the directive, keeping label and body
    const warnChip = container.querySelector('[data-testid="callout-edit-type-warning"]') as HTMLButtonElement;
    warnChip.dispatchEvent(new Event("mousedown"));
    expect(save).toHaveBeenLastCalledWith(":::warning[Heads up]\nbody line 1\nbody line 2\n:::");
    // the pressed state moved to the new type
    expect((container.querySelector('[data-testid="callout-edit-type-warning"]') as HTMLButtonElement).getAttribute("aria-pressed")).toBe("true");
    expect((container.querySelector('[data-testid="callout-edit-type-info"]') as HTMLButtonElement).getAttribute("aria-pressed")).toBe("false");

    // clearing the label drops the [..] header
    labelIn.value = "";
    labelIn.dispatchEvent(new Event("change"));
    expect(save).toHaveBeenLastCalledWith(":::warning\nbody line 1\nbody line 2\n:::");

    ctrl.destroy();
  });

  // Enter/Space fire `click` without `mousedown`. activate() rebuilds the row while the click is still
  // bubbling, so the handler must stop propagation or a new sibling chip would also save.
  it("activates a type chip from the keyboard exactly once", () => {
    const container = document.createElement("div");
    const save = vi.fn();
    const ctrl = infoCallout.editUI!.mount(container, asMacroSource(":::info\nx\n:::"), ctx, save);
    const dangerChip = container.querySelector('[data-testid="callout-edit-type-danger"]') as HTMLButtonElement;

    // keyboard activation: click with detail 0, no mousedown
    dangerChip.dispatchEvent(new MouseEvent("click", { detail: 0, bubbles: true }));
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenLastCalledWith(":::danger\nx\n:::");
    expect((container.querySelector('[data-testid="callout-edit-type-danger"]') as HTMLButtonElement).getAttribute("aria-pressed")).toBe("true");

    ctrl.destroy();
  });

  // mousedown applies the change. The following click is a no-op because the type already matches.
  it("commits a mouse click (mousedown then click) exactly once", () => {
    const container = document.createElement("div");
    const save = vi.fn();
    const ctrl = infoCallout.editUI!.mount(container, asMacroSource(":::info\nx\n:::"), ctx, save);
    const tipChip = container.querySelector('[data-testid="callout-edit-type-tip"]') as HTMLButtonElement;

    tipChip.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    tipChip.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenLastCalledWith(":::tip\nx\n:::");

    ctrl.destroy();
    expect(container.querySelector('[data-testid="callout-edit-type"]')).toBeNull();
  });

  it("gives each field a visible caption and a placeholder", () => {
    const container = document.createElement("div");
    const ctrl = infoCallout.editUI!.mount(container, asMacroSource(":::info\nx\n:::"), ctx, vi.fn());
    const caps = Array.from(container.querySelectorAll(".cm-lp-callout-edit-cap")).map((e) => e.textContent);
    expect(caps).toEqual(["Type", "Header", "Content"]);
    expect((container.querySelector('[data-testid="callout-edit-label"]') as HTMLInputElement).placeholder).toBeTruthy();
    expect((container.querySelector('[data-testid="callout-edit-body"]') as HTMLTextAreaElement).placeholder).toBeTruthy();
    ctrl.destroy();
  });

  it("localizes the panel strings", async () => {
    await i18n.changeLanguage("ja");
    try {
      const container = document.createElement("div");
      const ctrl = infoCallout.editUI!.mount(container, asMacroSource(":::info\nx\n:::"), ctx, vi.fn());
      expect(container.querySelector(".cm-lp-callout-edit-title")?.textContent).toBe("コールアウトを編集");
      const caps = Array.from(container.querySelectorAll(".cm-lp-callout-edit-cap")).map((e) => e.textContent);
      expect(caps).toEqual(["種別", "ヘッダー", "本文"]);
      // the type chips carry localized names too (shared with the icon-badge picker)
      expect(container.querySelector('[data-testid="callout-edit-type-note"]')?.textContent).toContain("ノート");
      expect(container.querySelector('[data-testid="callout-edit-type-warning"]')?.textContent).toContain("警告");
      expect((container.querySelector('[data-testid="callout-edit-label"]') as HTMLInputElement).placeholder).toBe("見出し（省略可）");
      ctrl.destroy();
    } finally {
      await i18n.changeLanguage("en"); // restore for other tests
    }
  });
});
