import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/utils";
import type { Heading } from "../editor/headings";

// The table of contents, display-only. Variants: "rail" (wide screens), "overlay" (narrow screens,
// shown while scrolling) and "sheet" (phones, inside TocChrome). The depth setting only filters.
export function Toc({
  headings, activeFrom, visibleFroms, depth, onJump, variant = "rail", subscribeScroll, rightPanelOpen = false,
}: {
  headings: Heading[];
  activeFrom: number | null;
  // Two highlight layers: `activeFrom` is the current heading. `visibleFroms` are headings whose section
  // is on screen, so a short final section the sample point cannot reach is still lit.
  visibleFroms?: number[];
  depth: number;
  onJump: (from: number) => void;
  variant?: "rail" | "overlay" | "sheet";
  subscribeScroll?: (fn: () => void) => () => void;
  // The overlay is `fixed right-3`, where right panels open. While one is open the overlay shifts left
  // by the panel width so both stay visible. The rail never collides, so only the overlay shifts.
  rightPanelOpen?: boolean;
}) {
  const { t } = useTranslation();
  const shown = headings.filter((h) => h.level <= depth);
  const minLevel = shown.length ? Math.min(...shown.map((h) => h.level)) : 1;
  const visible = useMemo(() => new Set(visibleFroms ?? []), [visibleFroms]);
  // Auto-follow keeps the highlighted run plus a couple of neighbours in view while scrolling a long TOC.
  // Only nav.scrollTop is set, since Element.scrollIntoView would scroll the content too.
  const navRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const nav = navRef.current;
    if (!nav || nav.scrollHeight <= nav.clientHeight) return; // short TOC (fits) → nothing to follow
    const items = Array.from(nav.querySelectorAll<HTMLElement>("[data-testid=toc-item]"));
    const hi = items.filter((el) => el.hasAttribute("data-active") || el.hasAttribute("data-visible"));
    if (hi.length === 0) return;
    const navRect = nav.getBoundingClientRect();
    const offTop = (el: HTMLElement) => el.getBoundingClientRect().top - navRect.top + nav.scrollTop;
    const rowH = hi[0]!.getBoundingClientRect().height || 24;
    const margin = rowH * 2; // keep ~2 neighbours visible on each side of the highlighted run (the scrolloff band)
    const runTop = offTop(hi[0]!) - margin;
    const last = hi[hi.length - 1]!;
    const runBottom = offTop(last) + last.getBoundingClientRect().height + margin;
    const viewTop = nav.scrollTop, viewBottom = nav.scrollTop + nav.clientHeight;
    let next = nav.scrollTop;
    if (runBottom - runTop >= nav.clientHeight) {
      // The run plus margins is taller than the nav, so centre the active item (or the run's start).
      const active = items.find((el) => el.hasAttribute("data-active")) ?? hi[0]!;
      next = offTop(active) - nav.clientHeight / 2 + active.getBoundingClientRect().height / 2;
    } else if (runTop < viewTop) {
      next = runTop; // run (with its top margin) sits above the view → scroll up to reveal it
    } else if (runBottom > viewBottom) {
      next = runBottom - nav.clientHeight; // run (with its bottom margin) sits below → scroll down to reveal it
    }
    nav.scrollTop = Math.max(0, Math.min(next, nav.scrollHeight - nav.clientHeight));
  }, [activeFrom, visibleFroms]);

  // Each scroll shows the overlay and resets a fade timer. It hides ~1.2s after scrolling stops.
  // Repeated setScrolling(true) does not re-render.
  const [scrolling, setScrolling] = useState(false);
  // Hold the overlay open while the pointer is over it.
  const [hovered, setHovered] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  // The overlay starts just below the measured bottom of the top-right control band
  // (data-testid="page-status"), so it never overlaps it as the band's size changes.
  const [overlayTop, setOverlayTop] = useState(112);
  useEffect(() => {
    if (variant !== "overlay") return;
    const measure = () => {
      const band = document.querySelector('[data-testid="page-status"]');
      if (band) setOverlayTop(Math.ceil(band.getBoundingClientRect().bottom) + 12);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [variant, scrolling]); // re-measure when it (re)appears, since the band may have moved or resized
  useEffect(() => {
    if (variant !== "overlay" || !subscribeScroll) return;
    return subscribeScroll(() => {
      setScrolling(true);
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setScrolling(false), 1200);
    });
  }, [variant, subscribeScroll]);
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);

  if (shown.length === 0) return null; // no headings → no rail/overlay clutter

  // Draw a run of consecutive highlighted items as one shape: a row rounds its top only when the row
  // above is not highlighted, and its bottom likewise. Each row keeps its tier colour.
  const isHi = (i: number): boolean => visible.has(shown[i]!.from) || activeFrom === shown[i]!.from;
  const list = (
    <ul className="m-0 list-none p-0">
      {shown.map((h, i) => {
        const hi = isHi(i);
        const roundTop = hi && !(i > 0 && isHi(i - 1));
        const roundBottom = hi && !(i < shown.length - 1 && isHi(i + 1));
        return (
          <li key={h.slug}>
            <button
              type="button"
              onClick={() => onJump(h.from)}
              data-testid="toc-item"
              data-active={activeFrom === h.from ? "" : undefined}
              data-visible={visible.has(h.from) ? "" : undefined}
              style={{ paddingLeft: `${6 + (h.level - minLevel) * 12}px` }}
              className={cn(
                "block w-full cursor-pointer truncate pr-2 text-left text-fg-dim transition-colors duration-[120ms] hover:text-foreground",
                // 44px rows in the phone sheet (Apple HIG). Rail and overlay keep their density.
                variant === "sheet" ? "min-h-11 py-2.5 text-[length:var(--text-ui)]" : "py-1 text-[length:var(--text-xs)]",
                // Round only the ends of a highlighted run.
                roundTop && "rounded-t",
                roundBottom && "rounded-b",
                // Visible but not current: full foreground and a faint neutral wash, so the three tiers
                // (idle, visible, active) are distinguishable.
                visible.has(h.from) && activeFrom !== h.from && "text-foreground bg-[color-mix(in_srgb,var(--fg)_8%,transparent)]",
                // The active heading: accent text and a faint accent wash on the row.
                activeFrom === h.from && "font-medium text-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_14%,transparent)]",
              )}
              data-tip={h.text}
            >{h.text || t("common.untitled")}</button>
          </li>
        );
      })}
    </ul>
  );

  if (variant === "overlay") {
    return (
      <nav
        ref={navRef}
        aria-label={t("toc.title")}
        data-testid="toc"
        data-variant="overlay"
        style={{ top: `${overlayTop}px` }}
        // Hovering holds the overlay open.
        onMouseEnter={() => { if (timer.current) window.clearTimeout(timer.current); setHovered(true); }}
        onMouseLeave={() => { setHovered(false); if (timer.current) window.clearTimeout(timer.current); timer.current = window.setTimeout(() => setScrolling(false), 1200); }}
        className={cn(
          // `top` is the measured bottom of the control band (see overlayTop). A solid panel, not
          // backdrop-blur (see app/BandFade.tsx).
          "fixed z-30 max-h-[70vh] w-[240px] overflow-y-auto rounded-lg border border-border/60 bg-panel p-3 shadow-lg transition-opacity duration-200",
          // Shift left by the panel width (--panel-w) while a right panel is open.
          rightPanelOpen ? "right-[calc(0.75rem+var(--panel-w))]" : "right-3",
          scrolling || hovered ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
        )}
      >
        {list}
      </nav>
    );
  }
  if (variant === "sheet") {
    return (
      <nav ref={navRef} aria-label={t("toc.title")} data-testid="toc" data-variant="sheet" className="min-h-0 overflow-y-auto">
        {list}
      </nav>
    );
  }
  // Rail: no panel background or border, so the active item is the only accent. py-2 leaves more room for
  // the list.
  return (
    <nav
      ref={navRef}
      aria-label={t("toc.title")}
      data-testid="toc"
      data-variant="rail"
      className="flex h-full min-h-0 w-full flex-col overflow-y-auto bg-transparent px-3 py-2 text-[length:var(--text-ui)]"
    >
      {list}
    </nav>
  );
}
