import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { SKELETON_DELAY_MS, SKELETON_LABEL_MS } from "./loading-block";

// The React face of the shared loading state (loading-block.ts is the DOM face for the editor and the
// rendered page). Both paint with `.wks-shimmer` and use the same delays. Placeholders are shaped like
// the final layout to avoid shift, and are static under prefers-reduced-motion. A component that waits
// for data uses these; loading-discovery.repo.test.ts fails on markup of its own.

// One neutral bar. `w` is any Tailwind width class so callers can shape a realistic paragraph.
export function Skeleton({ w = "w-full", h = "h-4", className = "" }: { w?: string; h?: string; className?: string }) {
  return (
    <div
      className={`${w} ${h} rounded wks-shimmer ${className}`}
      data-testid="skeleton-bar"
      aria-hidden="true"
    />
  );
}

// A page-body shaped skeleton: a heading, then paragraphs of ragged line lengths. Sized off the same
// type scale as rendered prose so the real content lands where the bars were.
export function ProseSkeleton({ testid = "prose-skeleton" }: { testid?: string }) {
  return (
    <div className="flex flex-col gap-3" data-testid={testid} role="status" aria-busy="true">
      <Skeleton w="w-1/2" h="h-7" className="mb-1" />
      <Skeleton />
      <Skeleton w="w-11/12" />
      <Skeleton w="w-4/5" />
      <Skeleton w="w-1/3" h="h-5" className="mt-4 mb-1" />
      <Skeleton w="w-full" />
      <Skeleton w="w-10/12" />
    </div>
  );
}

// A sidebar page-tree skeleton: a few indented rows (icon and label bar), distinct from the
// "No pages yet" empty state.
export function SidebarTreeSkeleton({ testid = "sidebar-skeleton" }: { testid?: string }) {
  const rows: { pad: string; w: string }[] = [
    { pad: "pl-2", w: "w-3/4" },
    { pad: "pl-2", w: "w-2/3" },
    { pad: "pl-5", w: "w-1/2" },
    { pad: "pl-5", w: "w-3/5" },
    { pad: "pl-2", w: "w-4/5" },
    { pad: "pl-8", w: "w-1/2" },
  ];
  return (
    <div className="flex flex-col gap-1.5 p-2" data-testid={testid} role="status" aria-busy="true">
      {rows.map((r, i) => (
        <div key={i} className={`flex items-center gap-1.5 ${r.pad}`}>
          <Skeleton w="w-4" h="h-4" className="flex-none" />
          <Skeleton w={r.w} h="h-4" />
        </div>
      ))}
    </div>
  );
}

// A list-row skeleton for the right panels (comments, history, attachments) and search results.
export function PanelRowsSkeleton({ rows = 4, testid = "panel-skeleton" }: { rows?: number; testid?: string }) {
  const widths = ["w-3/4", "w-11/12", "w-3/5", "w-5/6", "w-2/3", "w-4/5"];
  return (
    <div className="flex flex-col gap-2.5 py-1" data-testid={testid} role="status" aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-2">
          <Skeleton w="w-4" h="h-4" className="flex-none rounded-full" />
          <Skeleton w={widths[i % widths.length]} h="h-4" />
        </div>
      ))}
    </div>
  );
}

// Delays the skeleton so a fast load does not flash one: true only once `active` has been continuously
// true for `delayMs`.
export function useDelayedFlag(active: boolean, delayMs = SKELETON_DELAY_MS): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) { setShown(false); return; }
    const id = setTimeout(() => setShown(true), delayMs);
    return () => clearTimeout(id);
  }, [active, delayMs]);
  return shown;
}

// The whole loading state of a section that used to say only "Loading…": the box is there at once (so
// it is announced and can be found), the rows after the delay, the sentence only for a long wait.
export function LoadingRows({ testid = "loading-rows", label, rows = 2, className = "" }: { testid?: string; label?: string; rows?: number; className?: string }) {
  const { t } = useTranslation();
  const text = label ?? t("common.loading");
  const shown = useDelayedFlag(true);
  const long = useDelayedFlag(true, SKELETON_LABEL_MS);
  const widths = ["w-3/5", "w-4/5", "w-1/2"];
  return (
    <div className={`flex min-w-24 flex-col gap-2 py-1 print:hidden ${className}`} data-testid={testid} role="status" aria-busy="true" aria-label={text}>
      {shown && Array.from({ length: rows }, (_, i) => <Skeleton key={i} w={widths[i % widths.length]} h="h-3" />)}
      {/* Its line is held as soon as the rows are, so the sentence arrives without moving anything. */}
      {shown && <span className="h-4 truncate text-xs leading-4 text-fg-dim" data-testid="loading-rows-label">{long ? text : ""}</span>}
    </div>
  );
}
