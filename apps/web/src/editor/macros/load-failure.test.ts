// @vitest-environment happy-dom
// A diagram whose library does not download must say so and offer a retry, never end up blank.
import { describe, it, expect, vi } from "vitest";

vi.mock("mermaid", () => { throw new Error("chunk failed"); });
vi.mock("@excalidraw/excalidraw", () => { throw new Error("chunk failed"); });
vi.mock("@excalidraw/excalidraw/index.css", () => ({}));

// A frame that loads and then says nothing. The real host gets no page to load under the test DOM.
vi.mock("../../extensions/frame-host", () => ({
  frameUrlFor: () => "about:blank",
  mountExtensionFrame: (box: HTMLElement) => {
    const iframe = box.appendChild(document.createElement("iframe"));
    return { iframe, destroy: () => iframe.remove() };
  },
}));

const { mermaidMacro } = await import("../../extensions/bundled/mermaid/mermaid");
const { excalidrawMacro } = await import("./excalidraw");
const { installedMacros } = await import("../../extensions/installed");

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

describe("a library that does not load", () => {
  it.each([
    ["mermaid", () => mermaidMacro.liveRender!("flowchart TD; a-->b", { theme: "light" } as never)],
    ["excalidraw", () => excalidrawMacro.liveRender!(JSON.stringify({ elements: [{ type: "rectangle" }] }), { theme: "light" } as never)],
  ])("%s shows the failed state with a retry", async (_name, render) => {
    const el = render();
    await settle();
    expect(el.querySelector('[data-wks-placeholder="unreachable"]')).not.toBeNull();
    expect(el.querySelector(".wks-failed-retry")).not.toBeNull();
    expect(el.querySelector(".wks-loading")).toBeNull();
  });
});

describe("an installed extension that never reports a height", () => {
  it("offers a retry that mounts a new frame", async () => {
    vi.useFakeTimers();
    try {
      const [macro] = installedMacros(
        [{ id: "x", installId: "i1", version: "1", name: "Charts", macros: [{ kind: "fence", names: ["chart"], exportFidelity: "preserve" }] } as never],
        { frameOrigin: "https://frames.example", fetchCode: () => new Promise<string>(() => {}) },
      );
      const el = (macro as { liveRender: (b: string, c: unknown) => HTMLElement }).liveRender("a", { theme: "light" });
      document.body.replaceChildren(el);
      el.querySelector("iframe")!.dispatchEvent(new Event("load"));
      await vi.advanceTimersByTimeAsync(29_000);
      // Still waiting: nothing but the time limit ends this.
      expect(el.querySelector("iframe")).not.toBeNull();
      expect(el.querySelector(".wks-loading")).not.toBeNull();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(el.querySelector("iframe")).toBeNull();
      expect(el.querySelector(".wks-loading")).toBeNull();
      expect(el.textContent).toContain("a");
      el.querySelector<HTMLButtonElement>(".wks-failed-retry")!.click();
      expect(el.querySelector("iframe")).not.toBeNull();
      expect(el.querySelector(".wks-loading")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
