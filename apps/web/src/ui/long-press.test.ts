// @vitest-environment happy-dom
// Long press on touch, with fake timers and synthetic pointer events.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

let host: typeof import("./tooltip-host");
const ev = (type: string, x = 10, y = 10, extra: Record<string, unknown> = {}) =>
  Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clientX: x, clientY: y, button: 0, pointerType: "touch", ...extra });

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("pointer: coarse"), addEventListener() {}, removeEventListener() {} }));
  vi.resetModules();
  host = await import("./tooltip-host");
  host.installTooltipHost();
  document.body.innerHTML = "";
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function row() {
  const r = document.createElement("div");
  r.setAttribute("data-longpress-menu", "");
  r.setAttribute("data-tip-if-truncated", "A very long page name");
  const name = document.createElement("span"); name.setAttribute("data-testid", "tree-page-name"); r.appendChild(name);
  r.dataset.tipMeasure = "[data-testid=tree-page-name]";
  const trigger = document.createElement("button"); trigger.setAttribute("data-testid", "page-actions"); r.appendChild(trigger);
  document.body.appendChild(r);
  Object.defineProperty(name, "scrollWidth", { value: 300 }); Object.defineProperty(name, "clientWidth", { value: 100 });
  return { r, name, trigger };
}

describe("long press on a tree row", () => {
  it("opens the row menu after 500ms (a pointerdown on the page-actions trigger)", () => {
    const { name, trigger } = row();
    const opened = vi.fn(); trigger.addEventListener("pointerdown", opened);
    name.dispatchEvent(ev("pointerdown"));
    vi.advanceTimersByTime(host.LONG_PRESS_MS - 1); expect(opened).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2); expect(opened).toHaveBeenCalledTimes(1);
  });
  it("does nothing if the finger lifts early or moves more than the tolerance", () => {
    const { name, trigger } = row();
    const opened = vi.fn(); trigger.addEventListener("pointerdown", opened);
    name.dispatchEvent(ev("pointerdown")); vi.advanceTimersByTime(300); name.dispatchEvent(ev("pointerup")); vi.advanceTimersByTime(600);
    name.dispatchEvent(ev("pointerdown")); name.dispatchEvent(ev("pointermove", 40, 10)); vi.advanceTimersByTime(600);
    expect(opened).not.toHaveBeenCalled();
  });
  it("swallows the click that follows the lift so the page does not open", () => {
    const { r, name } = row();
    const clicked = vi.fn(); r.addEventListener("click", clicked);
    name.dispatchEvent(ev("pointerdown")); vi.advanceTimersByTime(600);
    name.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
    expect(clicked).not.toHaveBeenCalled();
    name.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); // only the first one
    expect(clicked).toHaveBeenCalledTimes(1);
  });
  it("ignores a mouse", () => {
    const { name, trigger } = row();
    const opened = vi.fn(); trigger.addEventListener("pointerdown", opened);
    name.dispatchEvent(ev("pointerdown", 10, 10, { pointerType: "mouse" })); vi.advanceTimersByTime(900);
    expect(opened).not.toHaveBeenCalled();
  });
});

describe("long press on a clipped name outside a menu row", () => {
  it("shows the full name, then hides it", () => {
    const el = document.createElement("span"); el.setAttribute("data-tip-if-truncated", "Full page title"); document.body.appendChild(el);
    Object.defineProperty(el, "scrollWidth", { value: 300 }); Object.defineProperty(el, "clientWidth", { value: 100 });
    el.dispatchEvent(ev("pointerdown")); vi.advanceTimersByTime(600);
    const tip = document.querySelector<HTMLElement>(".wks-tip");
    expect(tip?.textContent).toBe("Full page title"); expect(tip?.hidden).toBe(false);
    vi.advanceTimersByTime(host.LONG_PRESS_TIP_MS + 10); expect(tip?.hidden).toBe(true);
  });
  it("does nothing for a name that fits", () => {
    const el = document.createElement("span"); el.setAttribute("data-tip-if-truncated", "Short"); document.body.appendChild(el);
    Object.defineProperty(el, "scrollWidth", { value: 100 }); Object.defineProperty(el, "clientWidth", { value: 100 });
    expect(host.longPressActionFor(el)).toBeNull();
  });
});
