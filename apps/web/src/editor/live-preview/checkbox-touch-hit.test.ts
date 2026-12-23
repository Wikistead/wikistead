// @vitest-environment happy-dom
// A tap within the 44px box around a 13px checkbox reaches the checkbox. Line metrics are untouched
// because nothing about the widget DOM or CSS changes (the real-layout check needs a browser).
import { describe, it, expect, vi, afterEach } from "vitest";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { nearestExpandedBox, checkboxTouchHit, forwardCheckboxTap } from "./checkbox-touch-hit";

const box = (cx: number, cy: number, s = 13) => ({ left: cx - s / 2, right: cx + s / 2, top: cy - s / 2, bottom: cy + s / 2 });
afterEach(() => vi.unstubAllGlobals());

describe("nearestExpandedBox", () => {
  it("accepts a point 15px away from a 13px box (inside 44) and rejects 23px away", () => {
    expect(nearestExpandedBox([box(100, 100)], 115, 100)).toBe(0);
    expect(nearestExpandedBox([box(100, 100)], 123, 100)).toBe(-1);
    expect(nearestExpandedBox([box(100, 100)], 100, 85)).toBe(0);
  });
  it("picks the nearer box when two overlap", () => {
    expect(nearestExpandedBox([box(100, 100), box(100, 120)], 100, 116)).toBe(1);
  });
});

describe("checkboxTouchHit handler", () => {
  const setup = (coarse: boolean) => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: coarse && q.includes("pointer: coarse"), addEventListener() {}, removeEventListener() {} }));
    const parent = document.createElement("div"); document.body.appendChild(parent);
    const view = new EditorView({ state: EditorState.create({ doc: "x", extensions: [checkboxTouchHit] }), parent });
    const cb = document.createElement("input"); cb.type = "checkbox"; cb.className = "cm-lp-checkbox";
    cb.getBoundingClientRect = () => ({ ...box(100, 100), x: 93.5, y: 93.5, width: 13, height: 13, toJSON() {} }) as DOMRect;
    view.dom.appendChild(cb);
    const got = vi.fn(); cb.addEventListener("mousedown", got);
    return { view, cb, got };
  };
  const tap = (view: EditorView, x: number, y: number) => {
    const e = new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: x, clientY: y });
    forwardCheckboxTap(e, view); return e;
  };
  it("forwards a nearby tap to the checkbox on a coarse pointer", () => {
    const { view, got } = setup(true);
    const e = tap(view, 112, 100);
    expect(got).toHaveBeenCalledTimes(1); expect(e.defaultPrevented).toBe(true);
  });
  it("ignores a tap beyond the 44px box, and any tap on a fine pointer", () => {
    const a = setup(true); tap(a.view, 140, 100); expect(a.got).not.toHaveBeenCalled();
    const b = setup(false); tap(b.view, 112, 100); expect(b.got).not.toHaveBeenCalled();
  });
});
