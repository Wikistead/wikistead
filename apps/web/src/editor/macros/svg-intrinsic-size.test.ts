// @vitest-environment happy-dom
// The shrink of a wide diagram stops at 70% of its natural size (it scrolls sideways from there)
// instead of painting ~5px labels. This applies on touch for every diagram, and with a mouse only where the caller asks for it.
import { describe, it, expect, afterEach, vi } from "vitest";
import { applyIntrinsicSvgSize, FLOOR_VAR } from "./svg-intrinsic-size";

const mk = () => { const d = document.createElement("div"); d.innerHTML = '<svg viewBox="0 0 1000 300" width="100%"></svg>'; return d; };
afterEach(() => vi.unstubAllGlobals());
const media = (coarse: boolean) => vi.stubGlobal("matchMedia", (q: string) => ({ matches: coarse && q.includes("pointer: coarse"), addEventListener() {}, removeEventListener() {} }));
const floor = (opts?: { readableFloor?: boolean }) => { const d = mk(); applyIntrinsicSvgSize(d, opts); return d.querySelector("svg")!.style; };

describe("applyIntrinsicSvgSize floor", () => {
  it("floors at 70% of the viewBox on a coarse pointer", () => {
    media(true); expect(floor().getPropertyValue(FLOOR_VAR)).toBe("700px");
  });
  it("applies on a fine pointer only when requested (mermaid)", () => {
    media(false);
    expect(floor().getPropertyValue(FLOOR_VAR)).toBe("");
    expect(floor({ readableFloor: true }).getPropertyValue(FLOOR_VAR)).toBe("700px");
  });
  it("never sets min-width, since print and exports cannot scroll", () => {
    media(true); expect(floor({ readableFloor: true }).minWidth).toBe("");
  });
});
