import { StateEffect } from "@codemirror/state";
import { bandClearancePx } from "./band-clearance";
import { EditorView } from "@codemirror/view";
import type { MutableRefObject } from "react";
import { headingsExtension, extractHeadings, type Heading } from "./headings";
import { taskProgressExtension, type TaskProgress } from "./task-progress";
import { docStatsExtension, type DocStats } from "./doc-stats";

// Table of contents for a mounted CM view (editor and public page). The public view scrolls an outer
// container, so `scrollEl` and `bandPx` are injectable. Returns a cleanup.
export function wireToc(
  view: EditorView,
  opts: {
    onHeadings?: (h: Heading[]) => void;
    onActiveHeading?: (from: number | null) => void;
    // Sections intersecting the viewport, on change. The single active one goes to onActiveHeading.
    onVisibleHeadings?: (froms: number[]) => void;
    onScrollActivity?: () => void;
    tocJumpRef?: MutableRefObject<((from: number) => void) | null>;
    onTaskProgress?: (p: TaskProgress) => void;
    onDocStats?: (s: DocStats) => void;
    scrollEl?: HTMLElement; // default: CM scroller
    bandPx?: () => number; // sticky band height (default: content padding-top)
  },
): () => void {
  const cleanups: (() => void)[] = [];
  const scrollEl = (): HTMLElement => opts.scrollEl ?? view.scrollDOM;
  // On phones the band scrolls away, so use --wks-band-clear (0).
  const bandPx = (): number => (opts.bandPx ? opts.bandPx() : bandClearancePx(view.contentDOM, () => parseFloat(getComputedStyle(view.contentDOM).paddingTop) || 0));
  if (opts.onHeadings) view.dispatch({ effects: StateEffect.appendConfig.of(headingsExtension(opts.onHeadings)) });
  if (opts.onTaskProgress) view.dispatch({ effects: StateEffect.appendConfig.of(taskProgressExtension(opts.onTaskProgress)) });
  if (opts.onDocStats) view.dispatch({ effects: StateEffect.appendConfig.of(docStatsExtension(opts.onDocStats)) });
  // After a TOC click, hold that heading active until the user scrolls, or the jump's own scroll
  // events move it.
  let jumpPinned: number | null = null;
  if (opts.tocJumpRef) {
    const ref = opts.tocJumpRef;
    ref.current = (from: number) => {
      const pos = Math.min(from, view.state.doc.length);
      if (opts.scrollEl) {
        // With an outer scroller, `.cm-scroller` never scrolls, so scroll the container.
        const coords = view.coordsAtPos(pos);
        const el = opts.scrollEl;
        if (coords) el.scrollTo({ top: el.scrollTop + coords.top - el.getBoundingClientRect().top - bandPx() - 8, behavior: "smooth" });
      } else {
        // `select.jump` makes the scrolloff listener skip this.
        view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "start" }), userEvent: "select.jump" });
        if (!view.state.readOnly) view.focus();
      }
      jumpPinned = from; // until a user scroll
      opts.onActiveHeading?.(from);
    };
    cleanups.push(() => { ref.current = null; });
  }
  if (opts.onActiveHeading || opts.onVisibleHeadings || opts.onScrollActivity) {
    const reportActive = opts.onActiveHeading;
    const reportVisible = opts.onVisibleHeadings;
    const activity = opts.onScrollActivity;
    let raf = 0;
    let lastVisibleKey = "";
    const compute = () => {
      raf = 0;
      // Sample two points and compare positions with heading offsets. This works for either scroller.
      const rect = scrollEl().getBoundingClientRect();
      const hs = extractHeadings(view.state);
      const cx = rect.left + rect.width / 2;
      // posAtCoords non-precise returns the nearest position, so sampling past the content still works.
      const topPos = view.posAtCoords({ x: cx, y: rect.top + bandPx() + 8 }, false);
      const botPos = view.posAtCoords({ x: cx, y: rect.top + rect.height - 8 }, false);
      const lo = Math.min(topPos, botPos), hi = Math.max(topPos, botPos);
      // Visible sections intersecting [lo, hi].
      const visible: number[] = [];
      for (let i = 0; i < hs.length; i++) {
        const end = i + 1 < hs.length ? hs[i + 1]!.from : view.state.doc.length;
        if (hs[i]!.from <= hi && end >= lo) visible.push(hs[i]!.from);
      }
      if (reportVisible) {
        const key = visible.join(",");
        if (key !== lastVisibleKey) { lastVisibleKey = key; reportVisible(visible); }
      }
      // Active: last heading above the band.
      if (reportActive) {
        let active: number | null = null;
        for (const h of hs) { if (h.from <= topPos) active = h.from; else break; }
        // Tall intro: use the topmost visible heading.
        if (active == null && visible.length) active = visible[0]!;
        if (jumpPinned != null) active = jumpPinned;
        reportActive(active);
      }
    };
    const onScroll = () => {
      activity?.(); // narrow-screen TOC overlay
      if (!raf) raf = requestAnimationFrame(compute);
    };
    // A user scroll releases the hold.
    const releasePin = () => { jumpPinned = null; };
    const el = scrollEl();
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", releasePin, { passive: true });
    el.addEventListener("touchmove", releasePin, { passive: true });
    el.addEventListener("keydown", releasePin);
    cleanups.push(() => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", releasePin);
      el.removeEventListener("touchmove", releasePin);
      el.removeEventListener("keydown", releasePin);
      if (raf) cancelAnimationFrame(raf);
    });
    raf = requestAnimationFrame(compute);
  }
  return () => cleanups.forEach((c) => c());
}
