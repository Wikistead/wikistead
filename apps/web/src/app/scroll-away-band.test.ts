// @vitest-environment happy-dom
// Mobile scroll-away title band: shift and clipping, scroller swaps, and the clearance variable.
// Layout is checked in the mobile-page-layout e2e spec.
import { describe, it, expect, afterEach } from "vitest";
import { attachScrollAwayBand, bandShift, BAND_SCROLLER_SELECTOR } from "./scroll-away-band";
import { bandClearancePx } from "../editor/band-clearance";

const BAND_H = 190;

function surface() {
  const host = document.createElement("div");
  const band = document.createElement("div");
  Object.defineProperty(band, "offsetHeight", { configurable: true, get: () => BAND_H });
  host.appendChild(band);
  const scroller = mountScroller(host);
  document.body.appendChild(host);
  return { host, band, scroller };
}

function mountScroller(host: HTMLElement): HTMLElement {
  const lp = document.createElement("div");
  lp.className = "lp-editor-host";
  const cm = document.createElement("div");
  cm.className = "cm-editor";
  const sc = document.createElement("div");
  sc.className = "cm-scroller";
  cm.appendChild(sc);
  lp.appendChild(cm);
  host.appendChild(lp);
  return sc;
}

function scrollTo(el: HTMLElement, top: number) {
  Object.defineProperty(el, "scrollTop", { configurable: true, get: () => top });
  el.dispatchEvent(new Event("scroll"));
}

afterEach(() => { document.body.replaceChildren(); });

describe("bandShift", () => {
  it.each([
    [0, 0], [50, 50], [BAND_H, BAND_H], [BAND_H + 400, BAND_H], [-30, 0],
  ])("scrollTop %i → shift %i", (top, shift) => {
    expect(bandShift(top, BAND_H)).toBe(shift);
  });
});

describe("attachScrollAwayBand", () => {
  it("follows the top-level scroller and clips the part above the edge", () => {
    const { band, scroller } = surface();
    attachScrollAwayBand(band);
    expect(band.style.transform, "at the top the band sits where it always did").toBe("");
    scrollTo(scroller, 80);
    expect(band.style.transform).toBe("translateY(-80px)");
    expect(band.style.clipPath, "clip-path should hide the shifted part").toBe("inset(80px 0 0 0)");
    scrollTo(scroller, 900);
    expect(band.style.transform, "capped at the band's own height").toBe(`translateY(-${BAND_H}px)`);
    scrollTo(scroller, 0);
    expect(band.style.transform).toBe("");
    expect(band.style.clipPath).toBe("");
  });

  it("ignores a nested scroller (a table, a code block, an inner editor)", () => {
    const { band, scroller } = surface();
    const inner = document.createElement("div");
    scroller.appendChild(inner);
    attachScrollAwayBand(band);
    scrollTo(inner, 300);
    expect(band.style.transform).toBe("");
  });

  it("resets when the scroller is swapped", async () => {
    const { host, band, scroller } = surface();
    attachScrollAwayBand(band);
    scrollTo(scroller, 500);
    expect(band.style.transform).toBe(`translateY(-${BAND_H}px)`);
    scroller.closest(".lp-editor-host")!.remove();
    mountScroller(host);
    await Promise.resolve(); // MutationObserver delivery
    await new Promise((r) => setTimeout(r, 0));
    expect(band.style.transform, "band still shifted after the swap").toBe("");
  });

  it("sets the band clearance to 0 while attached and restores everything on cleanup", () => {
    const { host, band, scroller } = surface();
    host.style.setProperty("--wks-band-h", `${BAND_H}px`);
    const cleanup = attachScrollAwayBand(band);
    expect(host.style.getPropertyValue("--wks-band-clear")).toBe("0px");
    scrollTo(scroller, 60);
    cleanup();
    expect(host.style.getPropertyValue("--wks-band-clear")).toBe("");
    expect(band.style.transform).toBe("");
    expect(band.style.clipPath).toBe("");
    scrollTo(scroller, 120);
    expect(band.style.transform, "detached: no listener left behind").toBe("");
  });

  it("the selector names the top-level scroller only", () => {
    expect(BAND_SCROLLER_SELECTOR).toBe(".lp-editor-host > .cm-editor > .cm-scroller");
  });
});

describe("bandClearancePx", () => {
  it("prefers --wks-band-clear, then --wks-band-h, then 0", () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    expect(bandClearancePx(el)).toBe(0);
    el.style.setProperty("--wks-band-h", "190px");
    expect(bandClearancePx(el)).toBe(190);
    el.style.setProperty("--wks-band-clear", "0px");
    expect(bandClearancePx(el), "clearance should be 0 with a scroll-away band").toBe(0);
  });

  it("a caller's own fallback replaces the band-height default", () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    expect(bandClearancePx(el, () => 42)).toBe(42);
    el.style.setProperty("--wks-band-clear", "0px");
    expect(bandClearancePx(el, () => 42)).toBe(0);
  });
});
