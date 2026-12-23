import { useEffect, useLayoutEffect, useRef } from "react";
import type React from "react";

/** The fixed cap every list box gets at minimum. */
export const LIST_SCROLL_MAX = "max-h-[26rem]";
const CAP_REM = 26;

/** Content below the box up to this height (a "load more" line, a one-line note) does not count as
 *  "something follows", so the box still grows and that line stays visible under it. */
export const FOLLOW_TOLERANCE_PX = 64;

/** How close to the end of the box the user must scroll before the next page is requested. */
const REACH_END_PX = 64;

export interface FillInput {
  viewport: number;
  /** The box's top in the scrolling ancestor's content coordinates (independent of scroll). */
  top: number;
  /** Everything that must stay below the box: following content plus padding, borders and margins. */
  trailing: number;
  /** The part of `trailing` that is real content (following siblings), excluding spacing. */
  following: number;
  /** The fixed cap, in px. */
  cap: number;
}

/** The box's max-height. When content follows, the fixed cap. When nothing follows, down to the bottom
 *  of the screen, but never below the cap. Returns null for the cap (no override). */
export function fillMaxHeight({ viewport, top, trailing, following, cap }: FillInput): number | null {
  if (following > FOLLOW_TOLERANCE_PX) return null;
  const room = Math.floor(viewport - top - trailing);
  return room > cap ? room : null;
}

function px(v: string): number {
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

function isScroller(el: Element): boolean {
  return /(auto|scroll)/.test(getComputedStyle(el).overflowY);
}

/** The scrolling ancestor and the box's position in it. Walking up, in-flow siblings after the box
 *  count as following content, plus each level's bottom padding, border and margin. A parent's
 *  min-height is ignored, since empty stretch space is what the box may take. */
export function measureFill(box: HTMLElement): { input: FillInput; scroller: HTMLElement | null } {
  let scroller: HTMLElement | null = box.parentElement;
  while (scroller && scroller !== document.body && !isScroller(scroller)) scroller = scroller.parentElement;
  if (scroller === document.body) scroller = null;

  const rect = box.getBoundingClientRect();
  let end = rect.bottom + px(getComputedStyle(box).marginBottom);
  let followingEnd = rect.bottom;
  const takeFollowing = (from: Element) => {
    for (let sib = from.nextElementSibling; sib; sib = sib.nextElementSibling) {
      const s = getComputedStyle(sib);
      if (s.display === "none" || s.position === "absolute" || s.position === "fixed") continue;
      const r = sib.getBoundingClientRect();
      if (r.height === 0) continue;
      followingEnd = Math.max(followingEnd, r.bottom);
      end = Math.max(end, r.bottom + px(s.marginBottom));
    }
  };
  let cur: HTMLElement = box;
  for (;;) {
    takeFollowing(cur);
    const parent = cur.parentElement;
    if (!parent || parent === scroller || parent === document.body) break;
    const ps = getComputedStyle(parent);
    end += px(ps.paddingBottom) + px(ps.borderBottomWidth) + px(ps.marginBottom);
    cur = parent;
  }

  const rootFont = px(getComputedStyle(document.documentElement).fontSize) || 16;
  const cap = CAP_REM * rootFont;
  if (scroller) {
    const sr = scroller.getBoundingClientRect();
    const ss = getComputedStyle(scroller);
    end += px(ss.paddingBottom);
    const top = rect.top - sr.top - px(ss.borderTopWidth) + scroller.scrollTop;
    return { scroller, input: { viewport: scroller.clientHeight, top, trailing: end - rect.bottom, following: followingEnd - rect.bottom, cap } };
  }
  const bs = getComputedStyle(document.body);
  end += px(bs.paddingBottom) + px(bs.marginBottom);
  return {
    scroller: null,
    input: { viewport: window.innerHeight, top: rect.top + window.scrollY, trailing: end - rect.bottom, following: followingEnd - rect.bottom, cap },
  };
}

type ScrollBoxProps = React.ComponentProps<"div"> & {
  /** Called when the user scrolls to the end, and also when the box is not yet full (nothing to
   *  scroll). The caller guards against duplicate requests. */
  onReachEnd?: () => void;
  /** false = always the fixed cap, even when nothing follows. */
  fill?: boolean;
};

/** A page's list box: the list scrolls inside it, capped at `LIST_SCROLL_MAX`. When nothing follows,
 *  it reaches down to the bottom of the screen. A caller-set max-height (`max-h-` or `style.maxHeight`)
 *  disables the measuring. */
export function ScrollBox({ className = "", onReachEnd, fill = true, style, onScroll, ...rest }: ScrollBoxProps) {
  const ref = useRef<HTMLDivElement>(null);
  const reachEnd = useRef(onReachEnd);
  reachEnd.current = onReachEnd;
  const ownCap = /(^|\s)max-h-/.test(className) || style?.maxHeight !== undefined;
  const measuring = fill && !ownCap;

  // Not full yet, so no scroll would ever request the next page. Asked once per content height, so a
  // failed fetch does not become a retry loop.
  const askedAt = useRef(-1);
  const checkNotFull = () => {
    const el = ref.current;
    if (!el || !reachEnd.current || el.clientHeight === 0) return; // 0 = no layout (unit tests)
    if (el.scrollHeight > el.clientHeight + REACH_END_PX || askedAt.current === el.scrollHeight) return;
    askedAt.current = el.scrollHeight;
    reachEnd.current();
  };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !measuring || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const apply = () => {
      frame = 0;
      if (el.clientHeight === 0 && el.getBoundingClientRect().width === 0) return; // hidden
      const { input } = measureFill(el);
      const h = fillMaxHeight(input);
      const next = h === null ? "" : `${h}px`;
      if (el.style.maxHeight !== next) el.style.maxHeight = next;
      checkNotFull();
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(apply); };
    apply();
    // Size changes above or below the box resize an ancestor, and window resizes resize the scroller. The
    // result does not depend on the box's own height, so this cannot loop.
    const ro = new ResizeObserver(schedule);
    const { scroller } = measureFill(el);
    for (let a = el.parentElement; a; a = a.parentElement) {
      ro.observe(a);
      if (a === scroller || a === document.body) break;
    }
    window.addEventListener("resize", schedule);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", schedule);
      if (frame) cancelAnimationFrame(frame);
      el.style.maxHeight = "";
    };
  }, [measuring]);

  // After every render: new rows may still leave the box short of full.
  useEffect(checkNotFull);

  return (
    <div
      ref={ref}
      className={`${ownCap ? "" : LIST_SCROLL_MAX} overflow-y-auto ${className}`}
      style={style}
      onScroll={(e) => {
        onScroll?.(e);
        const el = e.currentTarget;
        if (reachEnd.current && el.scrollTop + el.clientHeight >= el.scrollHeight - REACH_END_PX) reachEnd.current();
      }}
      {...rest}
    />
  );
}
