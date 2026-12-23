// @vitest-environment happy-dom
// The full-screen figure viewer. Pointer events are synthetic here, and layout, real wheel / drag and
// the top layer are covered in a real browser (tests/e2e/specs/figure-viewer.spec.ts).
import { describe, it, expect, afterEach, vi } from "vitest";
import { openFigureViewer, fitScale, zoomAbout, MIN_SCALE, MAX_SCALE, MAX_FIT_VECTOR, MAX_FIT_BITMAP } from "./figure-viewer";

const ptr = (type: string, id: number, x: number, y: number) =>
  Object.assign(new Event(type, { bubbles: true, cancelable: true }), { pointerId: id, clientX: x, clientY: y, button: 0, pointerType: "touch" });
const mkSvg = (viewBox = "0 0 1000 400") => {
  const d = document.createElement("div");
  d.innerHTML = `<svg id="orig" viewBox="${viewBox}" width="1000" style="max-width:100%"><a href="https://example.com"><text>hi</text></a></svg>`;
  document.body.appendChild(d);
  return d.firstElementChild as SVGElement;
};
const q = <T extends HTMLElement>(id: string) => document.querySelector<T>(`[data-testid=${id}]`)!;
const viewer = () => document.querySelector<HTMLElement>("[data-testid=figure-viewer]");
const shown = () => viewer()!.querySelector<HTMLElement>(".wks-figure-viewer-figure")!;
const scaleOf = () => Number(shown().dataset.scale);
const key = (k: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  document.activeElement!.dispatchEvent(e);
  return e;
};
let open: { close(): void } | null = null;
const show = (...a: Parameters<typeof openFigureViewer>) => (open = openFigureViewer(...a));
afterEach(() => { open?.close(); open = null; document.body.innerHTML = ""; });

describe("pure helpers", () => {
  it("fits a wide figure and enlarges a small one, up to the cap", () => {
    expect(fitScale(1000, 400, 375, 667, 3)).toBeCloseTo(0.375);
    expect(fitScale(200, 100, 500, 900, 3)).toBeCloseTo(2.5);
    expect(fitScale(100, 50, 1400, 900, 3)).toBe(3);
  });
  it("zooms about a point and clamps", () => {
    expect(zoomAbout({ scale: 1, tx: 0, ty: 0 }, 2, 100, 100)).toEqual({ scale: 2, tx: -100, ty: -100 });
    expect(zoomAbout({ scale: 1, tx: 0, ty: 0 }, 1000, 0, 0).scale).toBe(MAX_SCALE);
    expect(zoomAbout({ scale: 1, tx: 0, ty: 0 }, 0.0001, 0, 0).scale).toBe(MIN_SCALE);
  });
});

describe("openFigureViewer", () => {
  it("is a labelled modal dialog showing a clone, leaving the page's svg untouched", () => {
    const src = mkSvg();
    const before = src.outerHTML;
    show(src, "Mermaid diagram");
    expect(viewer()!.tagName).toBe("DIALOG");
    expect(viewer()!.getAttribute("aria-modal")).toBe("true");
    expect(viewer()!.getAttribute("aria-label")).toBe("Mermaid diagram");
    expect(shown()).not.toBe(src);
    expect(shown().getAttribute("width")).toBe("1000");
    expect(shown().getAttribute("height")).toBe("400");
    expect(src.outerHTML).toBe(before);
    for (const b of Array.from(viewer()!.querySelectorAll("button"))) expect(b.getAttribute("aria-label")).toBeTruthy();
  });

  it("opens a small drawing enlarged, and a small bitmap less so", () => {
    show(mkSvg("0 0 40 20"), "d");
    expect(scaleOf()).toBe(MAX_FIT_VECTOR);
    open!.close();
    const img = document.createElement("img");
    Object.defineProperties(img, { naturalWidth: { value: 40 }, naturalHeight: { value: 20 } });
    img.src = "https://storage.example/authorised?sig=1";
    document.body.appendChild(img);
    show(img, "d");
    expect(scaleOf()).toBe(MAX_FIT_BITMAP);
    expect(shown().getAttribute("src")).toBe("https://storage.example/authorised?sig=1");
  });

  it("re-resolves an image whose URL has expired, once", async () => {
    const img = document.createElement("img");
    img.src = "https://storage.example/old";
    document.body.appendChild(img);
    const refresh = vi.fn(async () => "https://storage.example/new");
    show(img, "d", { refresh });
    shown().dispatchEvent(new Event("error"));
    await Promise.resolve(); await Promise.resolve();
    expect(shown().getAttribute("src")).toBe("https://storage.example/new");
    shown().dispatchEvent(new Event("error"));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("closes by the button, Escape and the empty area, and returns focus to the opener", () => {
    const opener = document.createElement("button"); document.body.appendChild(opener);
    for (const how of [
      () => q("figure-viewer-close").click(),
      () => key("Escape"),
      () => q("figure-viewer-stage").click(),
    ]) {
      opener.focus();
      show(mkSvg(), "d");
      expect(document.activeElement).toBe(q("figure-viewer-close"));
      how();
      expect(viewer()).toBeNull();
      expect(document.activeElement).toBe(opener);
    }
  });

  it("stays open on a click on the figure and falls back to returnTo for focus", () => {
    const back = document.createElement("button"); document.body.appendChild(back);
    (document.activeElement as HTMLElement | null)?.blur?.();
    show(mkSvg(), "d", { returnTo: back });
    shown().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(viewer()).not.toBeNull();
    key("Escape");
    expect(document.activeElement).toBe(back);
  });

  it("keeps Tab inside, wrapping both ways across the buttons and the diagram's links", () => {
    show(mkSvg(), "d");
    const first = viewer()!.querySelector("a")!; // the stage comes first in the dialog
    key("Tab");
    expect(document.activeElement).toBe(first);
    key("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(q("figure-viewer-close"));
  });

  it("keys zoom, fit and pan, and never reach the page's own shortcuts", () => {
    const page = vi.fn();
    document.addEventListener("keydown", page, true);
    show(mkSvg(), "d");
    const fit = scaleOf();
    key("+"); expect(scaleOf()).toBeGreaterThan(fit);
    key("-"); key("-"); expect(scaleOf()).toBeLessThan(fit);
    key("0"); expect(scaleOf()).toBeCloseTo(fit);
    const t = shown().style.transform;
    key("ArrowRight"); expect(shown().style.transform).not.toBe(t);
    key("k"); key("Escape");
    expect(page).not.toHaveBeenCalled();
    document.removeEventListener("keydown", page, true);
  });

  it("leaves Ctrl / Cmd combinations to the browser", () => {
    show(mkSvg(), "d");
    const fit = scaleOf();
    expect(key("+", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(scaleOf()).toBe(fit);
  });

  it("zooms and fits with the buttons", () => {
    show(mkSvg(), "d");
    const fit = scaleOf();
    q("figure-viewer-zoom-in").click(); expect(scaleOf()).toBeCloseTo(fit * 1.25, 2);
    q("figure-viewer-zoom-out").click(); q("figure-viewer-zoom-out").click(); expect(scaleOf()).toBeLessThan(fit);
    q("figure-viewer-fit").click(); expect(scaleOf()).toBeCloseTo(fit);
  });

  it("pinches with two pointers, pans with one, and stays open after a drag ends outside", () => {
    show(mkSvg(), "d");
    const stage = q("figure-viewer-stage");
    const before = scaleOf();
    stage.dispatchEvent(ptr("pointerdown", 1, 100, 300)); stage.dispatchEvent(ptr("pointerdown", 2, 200, 300));
    stage.dispatchEvent(ptr("pointermove", 2, 300, 300));
    expect(scaleOf()).toBeGreaterThan(before * 1.5);
    stage.dispatchEvent(ptr("pointerup", 1, 100, 300)); stage.dispatchEvent(ptr("pointerup", 2, 300, 300));
    stage.click(); expect(viewer()).not.toBeNull();
    const t0 = shown().style.transform;
    stage.dispatchEvent(ptr("pointerdown", 3, 50, 50)); stage.dispatchEvent(ptr("pointermove", 3, 90, 70)); stage.dispatchEvent(ptr("pointerup", 3, 90, 70));
    expect(shown().style.transform).not.toBe(t0);
    stage.click(); expect(viewer()).not.toBeNull();
  });

  it("wheel zooms", () => {
    show(mkSvg(), "d");
    const before = scaleOf();
    q("figure-viewer-stage").dispatchEvent(Object.assign(new Event("wheel", { bubbles: true, cancelable: true }), { deltaY: -200, deltaMode: 0, clientX: 10, clientY: 10, ctrlKey: false }));
    expect(scaleOf()).toBeGreaterThan(before);
  });

  it("opens inside the dialog showing the figure so focus traps do not conflict", () => {
    const host = document.createElement("div"); host.setAttribute("role", "dialog"); document.body.appendChild(host);
    const svg = mkSvg(); host.appendChild(svg);
    show(svg, "d");
    expect(viewer()!.parentElement).toBe(host);
  });
});
