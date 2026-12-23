import { useEffect, useState } from "react";

// On phones the title band overlay takes much of the screen, so it scrolls away with the body,
// translated up by the scroller's scrollTop and capped at its own height.
//
// Since the band no longer covers scrolled content, `--wks-band-clear` is set to 0 so TOC jumps and
// caret scrolling don't leave a band-sized gap (read by `bandClearancePx` in editor/band-clearance.ts).

/** The top-level CodeMirror scroller (nested editors are deeper). */
export const BAND_SCROLLER_SELECTOR = ".lp-editor-host > .cm-editor > .cm-scroller";

/** How far the band moves up: follows the scroll, capped at its own height. */
export function bandShift(scrollTop: number, bandHeight: number): number {
  return Math.min(Math.max(scrollTop, 0), Math.max(bandHeight, 0));
}

/**
 * Make `band` scroll away with the page body. `band` is the absolute overlay, and its parent holds the
 * CodeMirror surface. Returns the cleanup (restores the band and the clearance).
 */
export function attachScrollAwayBand(band: HTMLElement): () => void {
  const host = band.parentElement;
  if (!host) return () => {};
  let scroller: HTMLElement | null = null;
  let shift = -1;
  const apply = () => {
    const next = scroller ? bandShift(scroller.scrollTop, band.offsetHeight) : 0;
    if (next === shift) return;
    shift = next;
    band.style.transform = next ? `translateY(${-next}px)` : "";
    // Clip the part pushed above the surface so it doesn't paint over the page header. clip-path
    // also clips hit-testing, so the hidden part can't catch taps.
    band.style.clipPath = next ? `inset(${next}px 0 0 0)` : "";
  };
  const find = () => {
    const found = host.querySelector<HTMLElement>(BAND_SCROLLER_SELECTOR);
    if (found === scroller) return;
    // The surface was remounted (e.g. read ↔ edit), and the new scroller fires no scroll event.
    scroller = found;
    apply();
  };
  // scroll does not bubble, so listen in the capture phase and filter to the top-level scroller.
  const onScroll = (e: Event) => {
    if (e.target !== scroller) find();
    if (e.target === scroller) apply();
  };
  host.addEventListener("scroll", onScroll, { capture: true, passive: true });
  const mo = new MutationObserver(find);
  mo.observe(host, { childList: true, subtree: true });
  host.style.setProperty("--wks-band-clear", "0px");
  find();
  apply();
  return () => {
    host.removeEventListener("scroll", onScroll, { capture: true });
    mo.disconnect();
    host.style.removeProperty("--wks-band-clear");
    band.style.transform = "";
    band.style.clipPath = "";
  };
}

/** Phone breakpoint, matching the `md` breakpoint AppShell's drawer uses. */
export const SCROLL_AWAY_BAND_QUERY = "(max-width: 767px)";

/** Returns a callback ref for the band element. While `enabled`, the band scrolls away. */
export function useScrollAwayBand(enabled: boolean): (el: HTMLElement | null) => void {
  const [band, setBand] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!enabled || !band) return;
    return attachScrollAwayBand(band);
  }, [enabled, band]);
  return setBand;
}
