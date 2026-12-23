// The task checkbox is 13px, well under a 44px touch target. An <input> takes no pseudo-element and a
// wrapper would change the line height, so on a coarse pointer a mousedown within the 44x44 box
// around a checkbox is forwarded to it.
import { EditorView } from "@codemirror/view";

export const TOUCH_TARGET = 44;

interface Box { left: number; right: number; top: number; bottom: number }

/** The index of the box whose 44px-expanded area contains the point (nearest centre wins), or -1. */
export function nearestExpandedBox(boxes: Box[], x: number, y: number, target = TOUCH_TARGET): number {
  let best = -1;
  let bestD = Infinity;
  boxes.forEach((b, i) => {
    const padX = Math.max(0, (target - (b.right - b.left)) / 2);
    const padY = Math.max(0, (target - (b.bottom - b.top)) / 2);
    if (x < b.left - padX || x > b.right + padX || y < b.top - padY || y > b.bottom + padY) return;
    const d = Math.hypot(x - (b.left + b.right) / 2, y - (b.top + b.bottom) / 2);
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

const isCoarse = () => typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches;

export function forwardCheckboxTap(e: MouseEvent, view: EditorView): boolean {
  if (!isCoarse()) return false;
    const target = e.target as HTMLElement | null;
    if (target?.classList?.contains("cm-lp-checkbox")) return false; // already on the box: its own handler runs
    const boxes = Array.from(view.dom.querySelectorAll<HTMLInputElement>("input.cm-lp-checkbox:not(:disabled)"));
    if (boxes.length === 0) return false;
    const i = nearestExpandedBox(boxes.map((b) => b.getBoundingClientRect()), e.clientX, e.clientY);
    if (i < 0) return false;
    e.preventDefault();
    boxes[i]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY }));
    return true;
}

export const checkboxTouchHit = EditorView.domEventHandlers({ mousedown: forwardCheckboxTap });
