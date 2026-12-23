import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Toc } from "./Toc";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { Heading } from "../editor/headings";

// The rail is positioned and sized against its parent. Sizing with `50vw` ignores the sidebar and
// overflows the screen.
const COLUMN_HALF = 370; // half the reading column
const RAIL_GAP = 32; // 1rem beside the column + 1rem before the edge
const RAIL_MIN = 210;
const RAIL_MAX = 300;

/** The gutter this rail would occupy, from the container it is positioned in. */
export const railGutter = (containerWidth: number): number => containerWidth / 2 - COLUMN_HALF - RAIL_GAP;
/** Whether the rail fits, which a viewport media query cannot tell. */
export const railFitsIn = (containerWidth: number): boolean => railGutter(containerWidth) >= RAIL_MIN;

// Shared TOC chrome for member pages and the public reader: switches between rail, overlay and sheet.
// Both surfaces get headings from the same CM heading extension via `wireToc`. Presentation only.
export function TocChrome({
  headings,
  activeFrom,
  visibleFroms,
  depth,
  onJump,
  subscribeScroll,
  isWide,
  tocOn,
  railEnabled = true,
  railLeft = "calc(50% + 370px + 1rem)",
  railTop = "calc(var(--wks-band-h, 0px) + 0.5rem)",
  phone = false,
  sheetOpen = false,
  onSheetOpenChange,
}: {
  headings: Heading[];
  activeFrom: number | null;
  visibleFroms?: number[]; // the light-layer visible set (both rail and overlay)
  depth: number;
  onJump: (from: number) => void;
  subscribeScroll?: (fn: () => void) => () => void;
  isWide: boolean;
  tocOn: boolean;
  // Members suppress the wide rail while a right panel (comments/history/…) occupies the same zone.
  railEnabled?: boolean;
  railLeft?: string;
  railTop?: string;
  // On a phone there is neither rail nor scroll-peek overlay. The TOC button opens a bottom sheet
  // (useTocToggle owns its open state) and picking a heading closes it.
  phone?: boolean;
  sheetOpen?: boolean;
  onSheetOpenChange?: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  // Read from the DOM, because the rail is positioned against the container, which
  // changes when the sidebar opens or closes.
  const probe = useRef<HTMLSpanElement | null>(null);
  const [fits, setFits] = useState(false);
  useEffect(() => {
    const host = probe.current?.parentElement;
    if (!host) return;
    const read = () => setFits(railFitsIn(host.getBoundingClientRect().width));
    read();
    const ro = new ResizeObserver(read);
    ro.observe(host);
    return () => ro.disconnect();
  }, [headings.length, isWide, tocOn, railEnabled]);
  if (headings.length === 0) return null;
  if (phone) {
    return (
      <Dialog open={sheetOpen} onOpenChange={(o) => onSheetOpenChange?.(o)}>
        <DialogContent
          data-testid="toc-sheet"
          aria-describedby={undefined}
          // A bottom sheet: full width, at most 70% of the visible height (dvh, so browser toolbars do
          // not hide its last rows).
          className="top-auto bottom-0 left-0 w-full max-w-none translate-x-0 translate-y-0 gap-2 rounded-b-none p-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:w-full sm:max-w-none max-h-[70dvh] grid-rows-[auto_minmax(0,1fr)] data-[state=open]:slide-in-from-bottom data-[state=closed]:slide-out-to-bottom"
        >
          <DialogTitle className="m-0 pr-8 text-[length:var(--text-ui)] font-semibold">{t("toc.title")}</DialogTitle>
          <Toc headings={headings} activeFrom={activeFrom} visibleFroms={visibleFroms} depth={depth}
            onJump={(f) => { onSheetOpenChange?.(false); onJump(f); }} variant="sheet" />
        </DialogContent>
      </Dialog>
    );
  }
  // The toggle lives in the shared PageStatus ToggleButton on every surface.
  return (
    <>
      <span ref={probe} className="pointer-events-none absolute h-0 w-0" aria-hidden data-testid="toc-rail-probe" />
      {isWide && tocOn && railEnabled && fits && (
        // Offset by --wks-band-h to clear the header band. Width grows into the right whitespace,
        // clamped so it never reaches the reading column or overruns.
        <div
          data-print-hide
          className="pointer-events-none absolute bottom-2 z-[5]"
          data-testid="toc-rail"
          // Parent-relative like `left`, because `vw` would put the rail off screen.
          style={{ left: railLeft, top: railTop, width: `clamp(${RAIL_MIN}px, calc(50% - ${COLUMN_HALF}px - ${RAIL_GAP}px), ${RAIL_MAX}px)` }}
        >
          <div className="pointer-events-auto h-full">
            <Toc headings={headings} activeFrom={activeFrom} visibleFroms={visibleFroms} depth={depth} onJump={onJump} variant="rail" />
          </div>
        </div>
      )}
      {(!isWide || !fits) && tocOn && (
        // The overlay uses the two-layer highlight too, and auto-follow is rail-only (the overlay is
        // pointer-events-none).
        <Toc headings={headings} activeFrom={activeFrom} visibleFroms={visibleFroms} depth={depth} onJump={onJump} variant="overlay" subscribeScroll={subscribeScroll} rightPanelOpen={!railEnabled} />
      )}
    </>
  );
}
