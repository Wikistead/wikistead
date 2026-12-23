// Shared placement for floating panels, so none ends up off screen. A panel goes beside its anchor
// (a row in a list, without covering the list) or below it. Both flip when there is no room and clamp
// the other axis. Callers pass the measured panel size.

const GAP = 8;

/** Minimum gap between a floating panel and the window edge. Exported so Radix tooltips, which
 *  default to zero, use the same value. */
export const PANEL_EDGE = 8;
const EDGE = PANEL_EDGE;

export type Box = { width: number; height: number };
export type Viewport = { width: number; height: number };
export type At = { top: number; left: number };

const viewport = (): Viewport => ({ width: window.innerWidth, height: window.innerHeight });

/** Keep `start`..`start + size` inside `0..extent`, preferring `start`. */
function clamp(start: number, size: number, extent: number): number {
  return Math.max(EDGE, Math.min(start, extent - EDGE - size));
}

/**
 * Beside `beside`, level with `align`: `beside` is what must not be covered (an open list), `align`
 * the row being described. Opens to the right, or to the left when the right has no room.
 */
export function placeBeside(beside: DOMRect, align: DOMRect, panel: Box, vp: Viewport = viewport()): At {
  const right = beside.right + GAP;
  const fitsRight = right + panel.width <= vp.width - EDGE;
  // Use the left only if the panel fits there. With no room on either side, clamping on the right
  // covers less of the anchor.
  const leftSide = beside.left - GAP - panel.width;
  const left = fitsRight ? right : leftSide >= EDGE ? leftSide : clamp(right, panel.width, vp.width);
  return { top: clamp(align.top, panel.height, vp.height), left };
}

/** Below `anchor`, left-aligned and clamped, flipping above when it does not fit below. */
export function placeBelow(anchor: DOMRect, panel: Box, vp: Viewport = viewport()): At {
  const below = anchor.bottom + 4;
  const above = anchor.top - 4 - panel.height;
  // flip only if it fits above
  const top = below + panel.height <= vp.height - EDGE ? below : above >= EDGE ? above : clamp(below, panel.height, vp.height);
  return { top, left: clamp(anchor.left, panel.width, vp.width) };
}
