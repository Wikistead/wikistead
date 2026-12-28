import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { bandClearancePx } from "../band-clearance";

// Places the block affordances (the ✎ chrome row, the raw-mode rich-edit pill, the remote-presence
// box) so they never overlap. They have different offset parents, so CSS cannot do it. Runs in the
// measure phase and never dispatches. The presence box is never moved and nothing is hidden: a
// displaced affordance goes up, sideways or below the block.

// Order is priority: earlier entries win a contested slot.
const AFFORDANCES = [
  ".cm-macro-presence-box",
  ".cm-lp-macro-btnrow",
  ".cm-lp-nested-macro-edit",
  ".cm-lp-macro-richui-raw",
] as const;
const AFFORDANCE_SEL = AFFORDANCES.join(", ");
// Placed but never displaced: it is aligned with the local atom-selection ring.
const PINNED = ".cm-macro-presence-box";
// Affordances this plugin shows itself. Their class is applied in the write phase, so during a
// measure they count as visible if their block is about to be focused.
const OWNER_GATED = ".cm-lp-macro-richui-raw, .cm-lp-macro-btnrow, .cm-lp-nested-macro-edit-hover";

const GAP = 3; // px between stacked affordance rows

// One displacement variable per kind: only one block has focus at a time.
function varFor(el: HTMLElement): string | null {
  if (el.matches(".cm-lp-macro-richui-raw")) return "--aff-dy-pill";
  if (el.matches(".cm-lp-macro-btnrow")) return "--aff-dy-row";
  if (el.matches(".cm-lp-nested-macro-edit")) return "--aff-dy-nested";
  return null;
}
// Horizontal counterpart. Nested blocks have the container's chrome row above them, so they move sideways.
const dxVarFor = (el: HTMLElement): string | null => varFor(el)?.replace("--aff-dy-", "--aff-dx-") ?? null;

interface Placed { readonly el: HTMLElement; top: number; bottom: number; left: number; right: number; dy: number; dx: number }

const overlaps = (a: Placed, b: Placed): boolean =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

// An element at opacity 0 must not reserve a slot.
function isVisible(el: HTMLElement): boolean {
  const cs = getComputedStyle(el);
  if (cs.visibility === "hidden" || cs.display === "none") return false;
  return parseFloat(cs.opacity || "1") > 0.01;
}

// Focusable blocks. A macro nested in a layout container has no wrap, only a `data-mac-pos` slot,
// which the nested editor's host element replaces while it is edited.
const FOCUS_HOSTS = ".cm-lp-macro-wrap, [data-mac-pos], .cm-lp-slot-edit-island, .cm-lp-nested-edit-island";

// The innermost host holding the caret, else the innermost one under the pointer.
export function focusedWrap(view: EditorView, pointer: { x: number; y: number } | null): HTMLElement | null {
  const wraps = Array.from(view.dom.querySelectorAll<HTMLElement>(FOCUS_HOSTS));
  if (wraps.length === 0) return null;
  const innermost = (candidates: HTMLElement[]) =>
    candidates.find((w) => candidates.every((o) => o === w || o.contains(w))) ?? null;

  // DOM first: for a macro revealed as raw source, coordsAtPos can fall outside the rendered wrap.
  const cursorEl = view.dom.querySelector<HTMLElement>(".cm-cursor-primary") ?? view.dom.querySelector<HTMLElement>(".cm-cursor");
  const byDom = cursorEl ? innermost(wraps.filter((w) => w.contains(cursorEl))) : null;
  if (byDom) return byDom;
  const head = view.state.selection.main.head;
  const c = view.coordsAtPos(head);
  if (c) {
    const holding = wraps.filter((w) => {
      const r = w.getBoundingClientRect();
      return c.top >= r.top - 2 && c.bottom <= r.bottom + 2 && c.left >= r.left - 2 && c.left <= r.right + 2;
    });
    const byCaret = innermost(holding);
    if (byCaret) return byCaret;
  }
  if (!pointer) return null;
  const under = wraps.filter((w) => {
    const r = w.getBoundingClientRect();
    // The gutter above the block holds its chrome row. A nested host's gutter stops at the container's
    // top, or moving toward the container's row would hand focus to the nested block.
    let gutterTop = r.top - 24;
    const container = w.parentElement?.closest(".cm-lp-macro-wrap");
    if (container) gutterTop = Math.max(gutterTop, container.getBoundingClientRect().top);
    return pointer.x >= r.left && pointer.x <= r.right && pointer.y >= gutterTop && pointer.y <= r.bottom;
  });
  return innermost(under);
}

// Slot choice from geometry only.
export interface Rect { top: number; bottom: number; left: number; right: number }
export interface SlotInput {
  r: Rect & { width: number; height: number };
  bounds: Rect;
  content: Rect | null;
  peers: Rect[];
  step: number;
}
export function chooseSlot({ r, bounds, content, peers, step }: SlotInput): { dy: number; dx: number } | null {
  const inlineRoom = content ? content.right - r.left - r.width : 0;
  const cands: { dy: number; dx: number }[] = [{ dy: 0, dx: 0 }];
  for (let i = 1; i <= 4; i++) cands.push({ dy: -i * step, dx: 0 });
  // sideways on the original row: flush right inside the host, then flush left
  if (inlineRoom > 0) cands.push({ dy: 0, dx: Math.round(inlineRoom) });
  if (content && r.left - content.left > 0) cands.push({ dy: 0, dx: -Math.round(r.left - content.left) });
  for (let i = 1; i <= 4; i++) cands.push({ dy: i * step, dx: 0 });
  for (const { dy, dx } of cands) {
    const cand = { top: r.top + dy, bottom: r.bottom + dy, left: r.left + dx, right: r.right + dx };
    if (cand.top < bounds.top || cand.bottom > bounds.bottom) continue; // would leave the visible surface
    if (cand.left < bounds.left || cand.right > bounds.right) continue; // …in either axis
    if (peers.some((p) => !(cand.right <= p.left || cand.left >= p.right || cand.bottom <= p.top || cand.top >= p.bottom))) continue;
    return { dy, dx };
  }
  return null;
}

export function resolveAffordanceLayout(view: EditorView, focus: HTMLElement | null = null): Placed[] {
  const els = Array.from(view.dom.querySelectorAll<HTMLElement>(AFFORDANCE_SEL));
  // Not dy 0: that would clear the previous frame's placement while CodeMirror is rebuilding the chrome
  // row, and the pair would flicker back into overlap.
  if (els.length === 0) return [];

  // One pass over the whole viewport: affordances of different blocks never intersect.
  const rank = (el: HTMLElement): number => AFFORDANCES.findIndex((sel) => el.matches(sel));
  // Ownership uses closest(), so a container does not light up all its children.
  const willShow = (el: HTMLElement) =>
    isVisible(el) || (el.matches(OWNER_GATED) && focus != null && el.closest(FOCUS_HOSTS) === focus);
  // Measure without the current displacement, or the layout oscillates between frames.
  const applied = (el: HTMLElement): number => {
    const name = varFor(el);
    if (!name) return 0;
    return parseFloat(view.dom.style.getPropertyValue(name) || "0") || 0;
  };
  const appliedX = (el: HTMLElement): number => {
    const name = dxVarFor(el);
    if (!name) return 0;
    return parseFloat(view.dom.style.getPropertyValue(name) || "0") || 0;
  };
  const candidates = els
    .filter(willShow)
    .map((el) => {
      const b = el.getBoundingClientRect();
      const dy = applied(el);
      const dx = appliedX(el);
      return { el, r: { top: b.top - dy, bottom: b.bottom - dy, left: b.left - dx, right: b.right - dx, width: b.width, height: b.height } };
    })
    .filter((c) => c.r.width > 0 && c.r.height > 0)
    .sort((a, b) => rank(a.el) - rank(b.el) || a.r.top - b.r.top);

  // Bound by the outermost scroller: a nested editor's scroller starts at the block's top and would
  // reject every upward slot.
  const outerScroller = (() => {
    let node: HTMLElement | null = view.scrollDOM;
    for (let hop = view.scrollDOM.parentElement; hop; hop = hop.parentElement) {
      if (hop.classList.contains("cm-scroller")) node = hop; // an ancestor scroller means we are nested
    }
    return node;
  })();
  // The page header lies over the top of the scroller, so what is under it is not visible either. Where
  // the header scrolls away (phones), it still covers the top until it has scrolled past.
  const box = outerScroller.getBoundingClientRect();
  const headerH = parseFloat(getComputedStyle(outerScroller).getPropertyValue("--wks-band-h")) || 0;
  const covered = Math.max(bandClearancePx(outerScroller), headerH - outerScroller.scrollTop);
  const bounds = { top: box.top + covered, bottom: box.bottom, left: box.left, right: box.right };
  const placed: Placed[] = [];
  for (const { el, r } of candidates) {
    const cur: Placed = { el, top: r.top, bottom: r.bottom, left: r.left, right: r.right, dy: 0, dx: 0 };
    if (el.matches(PINNED)) { placed.push(cur); continue; }

    const step = r.height + GAP;
    // Above, then sideways, then below (which covers the block's own content).
    const host = el.closest<HTMLElement>(FOCUS_HOSTS);
    const content = host ? host.getBoundingClientRect() : null;
    const slot = chooseSlot({ r, bounds, content, peers: placed, step });
    if (slot) {
      placed.push({ ...cur, top: r.top + slot.dy, bottom: r.bottom + slot.dy, left: r.left + slot.dx, right: r.right + slot.dx, dy: slot.dy, dx: slot.dx });
    }
    // No free slot: leave it where it is, still visible.
    if (!placed.includes(cur) && !placed.some((p) => p.el === el)) placed.push(cur);
  }
  return placed;
}

export const affordanceLayout = ViewPlugin.fromClass(
  class {
    constructor(view: EditorView) {
      // The pointer position is an input (hovered block), so pointer events re-measure without dispatching.
      this.pointer = null;
      this.onMove = (e: PointerEvent) => { this.pointer = { x: e.clientX, y: e.clientY }; this.schedule(view); };
      this.onLeave = () => { this.pointer = null; this.schedule(view); };
      view.dom.addEventListener("pointermove", this.onMove);
      view.dom.addEventListener("pointerleave", this.onLeave);
      this.schedule(view);
    }
    pointer: { x: number; y: number } | null;
    onMove: (e: PointerEvent) => void;
    onLeave: () => void;
    update(u: ViewUpdate) { this.schedule(u.view); }
    destroy(): void { /* listeners die with view.dom */ }
    schedule(view: EditorView): void {
      view.requestMeasure({
        key: this,
        read: () => {
          const focus = focusedWrap(view, this.pointer);
          return { placed: resolveAffordanceLayout(view, focus), focus };
        },
        write: ({ placed, focus }) => {
          // CSS keys off this class instead of `:hover`.
          for (const w of Array.from(view.dom.querySelectorAll<HTMLElement>(FOCUS_HOSTS))) {
            w.classList.toggle("cm-aff-focus", w === focus);
          }
          // Show only the focused block's gated affordances, in the same pass that placed them.
          for (const el of Array.from(view.dom.querySelectorAll<HTMLElement>(OWNER_GATED))) {
            el.classList.toggle("cm-aff-shown", focus != null && el.closest(FOCUS_HOSTS) === focus);
          }
          // Variables on the editor root. CodeMirror recreates the elements, which would drop a transform set on them.
          const root = view.dom;
          for (const p of placed) {
            const name = varFor(p.el);
            if (!name) continue; // presence box
            const v = `${Math.round(p.dy)}px`;
            if (root.style.getPropertyValue(name) !== v) root.style.setProperty(name, v);
            const nameX = dxVarFor(p.el);
            if (nameX) {
              const vx = `${Math.round(p.dx)}px`;
              if (root.style.getPropertyValue(nameX) !== vx) root.style.setProperty(nameX, vx);
            }
          }
        },
      });
    }
  },
);
