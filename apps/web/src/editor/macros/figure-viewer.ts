// Full-screen viewer for figures. It clones what the page already drew (sanitized SVG or authorized
// <img>): no new markup path or fetch. A native modal <dialog> escapes clipped ancestors and stacks
// over other dialogs.
import i18n from "../../i18n";
import { ICON_CLOSE, ICON_FIT, ICON_MINUS, ICON_PLUS } from "./md-render";

export interface ViewState { scale: number; tx: number; ty: number }
export interface ViewerOptions {
  /** Focus target on close when nothing was focused at open. */
  returnTo?: HTMLElement | null;
  /** Re-resolves an expired image URL. */
  refresh?: () => Promise<string | null>;
}

export const MIN_SCALE = 0.25;
export const MAX_SCALE = 8;
// Max opening enlargement. The user can zoom further.
export const MAX_FIT_VECTOR = 3;
export const MAX_FIT_BITMAP = 2;
const ZOOM_STEP = 1.25;
const PAN_STEP = 60;
const CLICK_SLOP = 5; // px of travel still counted as a click
const EDGE = 16;
const BAR = 60; // toolbar strip, kept clear

/** Scale that fits w x h into vw x vh, enlarging up to `maxFit`. */
export function fitScale(w: number, h: number, vw: number, vh: number, maxFit = 1): number {
  if (!(w > 0) || !(h > 0) || !(vw > 0) || !(vh > 0)) return 1;
  return Math.min(maxFit, vw / w, vh / h);
}

/** Zoom by `factor` keeping stage point (cx, cy) fixed. */
export function zoomAbout(s: ViewState, factor: number, cx: number, cy: number, min = MIN_SCALE, max = MAX_SCALE): ViewState {
  const scale = Math.min(max, Math.max(min, s.scale * factor));
  const k = scale / s.scale;
  return { scale, tx: cx - (cx - s.tx) * k, ty: cy - (cy - s.ty) * k };
}

type Figure = SVGElement | HTMLImageElement;

function naturalSize(el: Figure, shown: DOMRect): { w: number; h: number } {
  if (el instanceof HTMLImageElement) {
    if (el.naturalWidth > 0 && el.naturalHeight > 0) return { w: el.naturalWidth, h: el.naturalHeight };
  } else {
    const vb = (el.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
    if (vb.length === 4 && vb.every(Number.isFinite) && vb[2]! > 0 && vb[3]! > 0) return { w: vb[2]!, h: vb[3]! };
  }
  return { w: shown.width || 300, h: shown.height || 150 };
}

function toolButton(testid: string, label: string, icon: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.setAttribute("data-testid", testid);
  b.setAttribute("aria-label", label);
  b.className = "wks-figure-viewer-btn";
  b.innerHTML = icon; // trusted constant
  b.addEventListener("click", onClick);
  return b;
}

export function openFigureViewer(figure: Figure, label: string, opts: ViewerOptions = {}): { close(): void } {
  const active = document.activeElement;
  // Pressing a plain figure only focuses the scroll container, so return to the figure's button then.
  const prevFocus = active instanceof HTMLElement && active !== document.body && (active.isContentEditable || active.tabIndex >= 0) ? active : null;
  const bitmap = figure instanceof HTMLImageElement;

  const dialog = document.createElement("dialog");
  dialog.className = "wks-figure-viewer";
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", label);
  dialog.setAttribute("data-testid", "figure-viewer");
  const stage = document.createElement("div");
  stage.className = "wks-figure-viewer-stage";
  stage.setAttribute("data-testid", "figure-viewer-stage");

  const clone = figure.cloneNode(true) as Figure;
  const { w, h } = naturalSize(figure, figure.getBoundingClientRect());
  for (const a of ["style", "class", "tabindex", "role", "data-testid"]) clone.removeAttribute(a);
  clone.setAttribute("width", String(w));
  clone.setAttribute("height", String(h));
  clone.classList.add("wks-figure-viewer-figure");
  if (clone instanceof HTMLImageElement) {
    clone.draggable = false;
    if (opts.refresh) {
      clone.addEventListener("error", () => { void opts.refresh!().then((url) => { if (url) clone.src = url; }); }, { once: true });
    }
  }
  stage.appendChild(clone);

  let state: ViewState = { scale: 1, tx: 0, ty: 0 };
  let fitted = true; // still at the opening view: a resize re-fits
  let min = MIN_SCALE;
  let max = MAX_SCALE;
  const percent = document.createElement("span");
  percent.className = "wks-figure-viewer-percent";
  percent.setAttribute("data-testid", "figure-viewer-percent");
  percent.setAttribute("aria-live", "polite");
  const apply = () => {
    clone.style.transform = `translate(${state.tx}px, ${state.ty}px) scale(${state.scale})`;
    clone.dataset.scale = state.scale.toFixed(3);
    percent.textContent = `${Math.round(state.scale * 100)}%`;
  };
  const stageRect = () => {
    const r = stage.getBoundingClientRect();
    return { left: r.left, top: r.top, w: r.width || window.innerWidth, h: r.height || window.innerHeight };
  };
  const fit = () => {
    const r = stageRect();
    const areaH = r.h - BAR - EDGE;
    const scale = fitScale(w, h, r.w - EDGE * 2, areaH, bitmap ? MAX_FIT_BITMAP : MAX_FIT_VECTOR);
    // Huge figures fit below the floor, so lower it or the first zoom step jumps.
    min = Math.min(MIN_SCALE, scale);
    max = Math.max(MAX_SCALE, scale * 4);
    state = { scale, tx: (r.w - w * scale) / 2, ty: BAR + (areaH - h * scale) / 2 };
    fitted = true;
    apply();
  };
  const zoom = (factor: number, cx?: number, cy?: number) => {
    const r = stageRect();
    state = zoomAbout(state, factor, cx ?? r.w / 2, cy ?? r.h / 2, min, max);
    fitted = false;
    apply();
  };
  const pan = (dx: number, dy: number) => {
    state = { ...state, tx: state.tx + dx, ty: state.ty + dy };
    fitted = false;
    apply();
  };

  const bar = document.createElement("div");
  bar.className = "wks-figure-viewer-bar";
  const closeButton = toolButton("figure-viewer-close", i18n.t("common.close"), ICON_CLOSE, () => closeViewer());
  const buttons = [
    toolButton("figure-viewer-zoom-out", i18n.t("macro.figure.zoomOut"), ICON_MINUS, () => zoom(1 / ZOOM_STEP)),
    toolButton("figure-viewer-zoom-in", i18n.t("macro.figure.zoomIn"), ICON_PLUS, () => zoom(ZOOM_STEP)),
    toolButton("figure-viewer-fit", i18n.t("macro.figure.fit"), ICON_FIT, fit),
    closeButton,
  ];
  bar.append(buttons[0]!, percent, ...buttons.slice(1));
  dialog.append(stage, bar);
  // Inside the figure's own dialog if any, or its focus trap pulls focus back.
  (figure.closest<HTMLElement>("[role=dialog], dialog") ?? document.body).appendChild(dialog);
  dialog.showModal();
  fit();

  // --- pointers: one pans, two pinch ---
  const pts = new Map<number, { x: number; y: number }>();
  let lastDist = 0;
  let travelled = 0; // a drag must not end as a click
  let multi = false;
  const dist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a!.x - b!.x, a!.y - b!.y); };
  const mid = () => { const [a, b] = [...pts.values()]; return { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 }; };
  stage.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (pts.size === 0) { travelled = 0; multi = false; }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) { lastDist = dist(); multi = true; }
  });
  stage.addEventListener("pointermove", (e) => {
    const p = pts.get(e.pointerId);
    if (!p) return;
    const step = Math.hypot(e.clientX - p.x, e.clientY - p.y);
    travelled += step;
    if (pts.size === 1) {
      if (travelled <= CLICK_SLOP) return; // keeps the slop once the drag starts
      // Capture only once it is a drag. Capturing on press would retarget clicks away from links.
      if (!stage.classList.contains("is-dragging")) {
        stage.classList.add("is-dragging");
        try { stage.setPointerCapture?.(e.pointerId); } catch { /* already released */ }
      }
      pan(e.clientX - p.x, e.clientY - p.y);
      p.x = e.clientX; p.y = e.clientY;
      return;
    }
    const r = stageRect();
    const before = mid();
    p.x = e.clientX; p.y = e.clientY;
    const d = dist();
    const after = mid();
    if (lastDist > 0 && d > 0) zoom(d / lastDist, after.x - r.left, after.y - r.top);
    pan(after.x - before.x, after.y - before.y);
    lastDist = d;
  });
  const up = (e: PointerEvent) => {
    pts.delete(e.pointerId);
    lastDist = 0;
    if (pts.size === 0) stage.classList.remove("is-dragging");
  };
  stage.addEventListener("pointerup", up);
  stage.addEventListener("pointercancel", up);
  const wasDrag = () => travelled > CLICK_SLOP || multi;
  stage.addEventListener("click", (e) => {
    if (wasDrag()) { e.preventDefault(); return; } // a drag ending on a link must not follow it
    if (!clone.contains(e.target as Node)) closeViewer(); // the empty area is the backdrop
  });
  // Double tap zooms in (to at least full size), again zooms out.
  stage.addEventListener("dblclick", (e) => {
    if (!clone.contains(e.target as Node)) return;
    const r = stageRect();
    if (fitted) zoom(Math.max(2, 1 / state.scale), e.clientX - r.left, e.clientY - r.top); else fit();
  });
  dialog.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = stageRect();
    const unit = e.deltaMode === 1 ? 16 : 1; // Firefox reports lines
    zoom(Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });

  // --- keys ---
  const onKey = (e: KeyboardEvent) => {
    // Modal: no key reaches page shortcuts or a dialog underneath.
    e.stopImmediatePropagation();
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return; // browser shortcuts
    const act: Record<string, () => void> = {
      Escape: () => closeViewer(),
      "+": () => zoom(ZOOM_STEP), "=": () => zoom(ZOOM_STEP),
      "-": () => zoom(1 / ZOOM_STEP), "_": () => zoom(1 / ZOOM_STEP),
      "0": fit,
      ArrowLeft: () => pan(PAN_STEP, 0), ArrowRight: () => pan(-PAN_STEP, 0),
      ArrowUp: () => pan(0, PAN_STEP), ArrowDown: () => pan(0, -PAN_STEP),
      Tab: () => {
        const items = Array.from(dialog.querySelectorAll<HTMLElement | SVGElement>("button, .wks-figure-viewer-stage a[href]"));
        const at = items.indexOf(document.activeElement as HTMLElement | SVGElement);
        const next = (at + (e.shiftKey ? -1 : 1) + items.length) % items.length;
        items[at < 0 ? 0 : next]?.focus();
      },
    };
    const run = Object.prototype.hasOwnProperty.call(act, e.key) ? act[e.key] : undefined;
    if (!run) return;
    e.preventDefault();
    run();
  };
  window.addEventListener("keydown", onKey, true); // window capture runs before document handlers
  const onResize = () => { if (fitted) fit(); };
  window.addEventListener("resize", onResize);

  let closed = false;
  function closeViewer() {
    if (closed) return;
    closed = true;
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", onResize);
    dialog.remove();
    // A peer's edit may have rebuilt the widget.
    const target = prevFocus?.isConnected ? prevFocus : opts.returnTo?.isConnected ? opts.returnTo : null;
    target?.focus({ preventScroll: true });
  }
  dialog.addEventListener("cancel", (e) => { e.preventDefault(); closeViewer(); }); // Android back gesture
  dialog.addEventListener("close", closeViewer);
  closeButton.focus();
  return { close: closeViewer };
}
