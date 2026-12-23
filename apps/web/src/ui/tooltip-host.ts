import { TOOLTIP_DELAY_MS } from "../components/ui/tooltip";
import { HINT_CLOSE_GRACE_MS, HINT_EXIT_MS } from "./hint-panel";

// Delegated tooltip for DOM built outside React (CodeMirror widgets, macro chrome), with the
// <Tooltip> delay and styling.
//   - `data-tip`: always shown (use instead of `title`).
//   - `data-tip-if-truncated`: shown only if clipped, measured after the delay, since hovering can
//     reveal buttons that narrow the label.
// One listener pair and one bubble on <body>. Touch gets no hover tooltip (it would eat the tap), only a
// long press: the row menu (`data-longpress-menu`) or a clipped label's full text.

let bubble: HTMLDivElement | null = null;
let showTimer: number | null = null;
let hideTimer: number | null = null;
let exitTimer: number | null = null;
let current: HTMLElement | null = null;
let installed = false;
// true from a pointer press until the next key press: focus that follows a click is not keyboard focus
let pointerFocus = false;

function ensureBubble(): HTMLDivElement {
  if (bubble?.isConnected) return bubble;
  const el = document.createElement("div");
  el.className = "wks-tip";
  el.setAttribute("role", "tooltip");
  el.hidden = true;
  document.body.appendChild(el);
  bubble = el;
  return el;
}

function place(target: HTMLElement, tip: HTMLDivElement): void {
  const r = target.getBoundingClientRect();
  tip.hidden = false;
  // measure after showing (a hidden element has no box), then clamp into the viewport
  const t = tip.getBoundingClientRect();
  const gap = 6;
  // `data-tip-side="bottom"` on the target or an ancestor opens it below, so tooltips on controls under
  // the app header do not cover it.
  const below = !!target.closest('[data-tip-side="bottom"]');
  let top = below ? r.bottom + gap : r.top - t.height - gap;
  if (!below && top < 4) top = r.bottom + gap; // flip below when there is no room above
  if (below && top + t.height > window.innerHeight - 4) top = r.top - t.height - gap;
  let left = r.left + r.width / 2 - t.width / 2;
  left = Math.max(4, Math.min(left, window.innerWidth - t.width - 4));
  tip.style.top = `${Math.round(top)}px`;
  tip.style.left = `${Math.round(left)}px`;
}

function hide(): void {
  if (showTimer != null) { window.clearTimeout(showTimer); showTimer = null; }
  if (hideTimer != null) { window.clearTimeout(hideTimer); hideTimer = null; }
  if (exitTimer != null) { window.clearTimeout(exitTimer); exitTimer = null; }
  current = null;
  if (bubble) { bubble.hidden = true; bubble.removeAttribute("data-state"); bubble.textContent = ""; }
}

// The bubble node is reused, so the exit animation is a state flag. Re-entering during it clears the
// flag.
function fadeOut(): void {
  if (!bubble || bubble.hidden) return hide();
  bubble.dataset.state = "closed";
  current = null;
  exitTimer = window.setTimeout(() => { exitTimer = null; hide(); }, HINT_EXIT_MS);
}

// The same close grace as the floating panels, so the pointer can cross small gaps. Scroll, resize,
// Escape and pointer press call `hide()` directly because the anchor has moved.
function hideAfterGrace(): void {
  if (hideTimer != null) window.clearTimeout(hideTimer);
  hideTimer = window.setTimeout(() => { hideTimer = null; fadeOut(); }, HINT_CLOSE_GRACE_MS);
}

// True while the ellipsis is showing. Rounded to ignore sub-pixel differences.
const isTruncated = (el: HTMLElement): boolean => el.scrollWidth - el.clientWidth > 1;

// `data-tip-measure` separates the anchor (the row the pointer must stay in) from the measured
// label, whose width changes when hover buttons appear. Without it the target measures itself.
const measuredEl = (target: HTMLElement): HTMLElement => {
  const sel = target.dataset.tipMeasure;
  if (!sel) return target;
  return (target.querySelector(sel) as HTMLElement | null) ?? target;
};

function textFor(target: HTMLElement): string | undefined {
  const conditional = target.dataset.tipIfTruncated;
  if (conditional) return isTruncated(measuredEl(target)) ? conditional : undefined;
  return target.dataset.tip || undefined;
}

function scheduleFor(target: HTMLElement): void {
  if (hideTimer != null) { window.clearTimeout(hideTimer); hideTimer = null; }
  // Presence check only. Whether a conditional tooltip applies is decided after the delay.
  if (!target.dataset.tip && !target.dataset.tipIfTruncated) return;
  if (current === target) return;
  hide();
  current = target;
  showTimer = window.setTimeout(() => {
    // the pointer may have left during the delay
    if (current !== target || !target.isConnected) return hide();
    const text = textFor(target); // re-measured now: the hover buttons are in place
    if (!text) return hide();
    const tip = ensureBubble();
    tip.textContent = text;
    place(target, tip);
  }, TOOLTIP_DELAY_MS);
}

const tipTargetFrom = (node: EventTarget | null): HTMLElement | null =>
  (node as HTMLElement | null)?.closest?.("[data-tip], [data-tip-if-truncated]") as HTMLElement | null;

// Idempotent: one install per document (HMR self-accepts + reloads, so no double install in dev).
export function installTooltipHost(): void {
  if (installed || typeof document === "undefined") return;
  installed = true;
  // Coarse pointers (touch): no hover tooltips, long press only (see the top of the file).
  if (window.matchMedia?.("(pointer: coarse)").matches) { installLongPress(); return; }

  document.addEventListener("pointerover", (e) => {
    const t = tipTargetFrom(e.target);
    if (t) scheduleFor(t); else if (current && !current.contains(e.target as Node)) hide();
  }, true);
  document.addEventListener("pointerout", (e) => {
    const t = tipTargetFrom(e.target);
    if (t && t === current) hideAfterGrace();
  }, true);
  // Keyboard focus only. A mouse press hides the bubble and then focuses the button, which would show
  // it again over the panel just opened. Any key clears the pointer mark.
  document.addEventListener("focusin", (e) => {
    if (pointerFocus) return;
    const t = tipTargetFrom(e.target);
    if (t) scheduleFor(t);
  }, true);
  document.addEventListener("keydown", () => { pointerFocus = false; }, true);
  document.addEventListener("focusout", () => hideAfterGrace(), true);
  // anything that moves the anchor invalidates the placement
  document.addEventListener("scroll", () => hide(), true);
  window.addEventListener("resize", () => hide());
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hide(); }, true);
  document.addEventListener("pointerdown", () => { pointerFocus = true; hide(); }, true);
}

// ---- long press on touch --------------------------------------------------------------------------
export const LONG_PRESS_MS = 500;
export const LONG_PRESS_MOVE_PX = 10; // a finger that travels further is a scroll or a drag
export const LONG_PRESS_TIP_MS = 3500;

/** What a long press on `target` should do: open the row menu, show the clipped name, or nothing. */
export function longPressActionFor(target: HTMLElement | null): "menu" | "tip" | null {
  const menuRow = target?.closest?.("[data-longpress-menu]") as HTMLElement | null;
  if (menuRow?.querySelector("[data-testid=page-actions]")) return "menu";
  const tipEl = target?.closest?.("[data-tip-if-truncated]") as HTMLElement | null;
  if (tipEl && textFor(tipEl)) return "tip";
  return null;
}

function installLongPress(): void {
  let timer: number | null = null;
  let startX = 0;
  let startY = 0;
  let synthetic = false;
  let swallowClickUntil = 0;
  let tipTimer: number | null = null;
  const cancel = () => { if (timer != null) { window.clearTimeout(timer); timer = null; } };
  const hideTip = () => { if (tipTimer != null) { window.clearTimeout(tipTimer); tipTimer = null; } hide(); };

  document.addEventListener("pointerdown", (e) => {
    if (synthetic) return;
    hideTip();
    if (e.pointerType === "mouse" || e.button > 0) return;
    const target = e.target as HTMLElement | null;
    if (!longPressActionFor(target)) return;
    cancel();
    startX = e.clientX; startY = e.clientY;
    timer = window.setTimeout(() => {
      timer = null;
      if (!target?.isConnected) return;
      const action = longPressActionFor(target); // re-decided now: layout may have changed in 500ms
      if (action === "menu") {
        const trigger = (target.closest("[data-longpress-menu]") as HTMLElement).querySelector<HTMLElement>("[data-testid=page-actions]");
        if (!trigger) return;
        swallowClickUntil = Date.now() + 1500; // the lift of this same finger must not also open the page
        synthetic = true;
        try { trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "touch" })); }
        finally { synthetic = false; }
        navigator.vibrate?.(10);
      } else if (action === "tip") {
        const el = target.closest("[data-tip-if-truncated]") as HTMLElement;
        const text = textFor(el);
        if (!text) return;
        swallowClickUntil = Date.now() + 1500;
        const tip = ensureBubble();
        tip.textContent = text;
        place(el, tip);
        tipTimer = window.setTimeout(hideTip, LONG_PRESS_TIP_MS);
      }
    }, LONG_PRESS_MS);
  }, true);
  document.addEventListener("pointermove", (e) => {
    if (timer != null && Math.hypot(e.clientX - startX, e.clientY - startY) > LONG_PRESS_MOVE_PX) cancel();
  }, true);
  for (const type of ["pointerup", "pointercancel", "scroll"] as const) document.addEventListener(type, cancel, true);
  // The browser's own long-press menu (Android) and the click that follows the lift are both unwanted.
  document.addEventListener("contextmenu", (e) => {
    if (longPressActionFor(e.target as HTMLElement)) e.preventDefault();
  }, true);
  document.addEventListener("click", (e) => {
    if (Date.now() < swallowClickUntil) { swallowClickUntil = 0; e.preventDefault(); e.stopPropagation(); }
  }, true);
}
