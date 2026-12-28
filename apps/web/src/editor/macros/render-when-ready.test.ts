// @vitest-environment happy-dom
// The host's states for a block that waits: loading, late, failed with a retry, invalid.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { GIVE_UP_MS, renderWhenReady } from "./render-when-ready";
import "./index";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const flush = () => vi.advanceTimersByTimeAsync(0);
const deferred = () => { let resolve!: (v: string) => void; let reject!: (e: unknown) => void; const promise = new Promise<string>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

function mount(macro = "mermaid") {
  const el = document.createElement("div");
  const calls: ReturnType<typeof deferred>[] = [];
  renderWhenReady(el, {
    macro,
    load: () => { const d = deferred(); calls.push(d); return d.promise; },
    draw: (v) => { if (v === "bad") throw new Error("syntax"); el.textContent = v; },
  });
  return { el, calls };
}
const retry = (el: Element) => el.querySelector<HTMLButtonElement>(".wks-failed-retry");

describe("renderWhenReady", () => {
  it("picks the skeleton from the macro's definition", () => {
    expect(mount("mermaid").el.querySelector(".wks-loading-diagram")).not.toBeNull();
    expect(mount("excalidraw").el.querySelector(".wks-loading-diagram")).not.toBeNull();
    expect(mount("embed-page").el.querySelector(".wks-loading-rows")).not.toBeNull();
    expect(mount("embed-external").el.querySelector(".wks-loading-rect")).not.toBeNull();
    expect(mount("unknown").el.querySelector(".wks-loading-rect")).not.toBeNull();
  });

  it("draws the result and leaves no state behind", async () => {
    const { el, calls } = mount();
    calls[0]!.resolve("drawn");
    await flush();
    expect(el.textContent).toBe("drawn");
    expect(el.hasAttribute("data-wks-placeholder")).toBe(false);
  });

  it("offers a retry when the load fails, and the retry draws", async () => {
    const { el, calls } = mount();
    calls[0]!.reject(new Error("chunk"));
    await flush();
    expect(el.getAttribute("data-wks-placeholder")).toBe("unreachable");
    retry(el)!.click();
    expect(el.querySelector(".wks-loading")).not.toBeNull();
    calls[1]!.resolve("drawn");
    await flush();
    expect(el.textContent).toBe("drawn");
  });

  it("offers a retry when nothing comes, and still draws a late result", async () => {
    const { el, calls } = mount();
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS);
    expect(retry(el)).not.toBeNull();
    calls[0]!.resolve("late");
    await flush();
    expect(el.textContent).toBe("late");
    expect(el.hasAttribute("data-wks-placeholder")).toBe(false);
  });

  it("offers a reload, not a retry, when the app's own code did not download", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    try {
      const { el, calls } = mount();
      calls[0]!.reject(new TypeError("Failed to fetch dynamically imported module: /assets/x.js"));
      await flush();
      expect(retry(el)!.textContent).toBe("Reload");
      retry(el)!.click();
      expect(reload).toHaveBeenCalledOnce();
      expect(calls).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("calls a throw from draw invalid source, with no retry", async () => {
    const { el, calls } = mount();
    calls[0]!.resolve("bad");
    await flush();
    expect(el.getAttribute("data-wks-placeholder")).toBe("invalid");
    expect(retry(el)).toBeNull();
  });
});
