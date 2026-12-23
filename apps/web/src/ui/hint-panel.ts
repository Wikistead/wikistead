import { TOOLTIP_DELAY_MS, TOOLTIP_CLOSE_GRACE_MS } from "../components/ui/tooltip";

// The shared box for floating explanations (Select hints, the group-roles list, tooltip content).
// `break-words` lets long role names, group names and subs wrap inside the narrow `px-2` panel.
// Placement lives in `panel-placement`.
export const HINT_PANEL =
  "rounded-md border border-border bg-panel px-2 py-1.5 shadow-md [overflow-wrap:anywhere]";

/** Width of the capability-list panel. Other panels size to their content. */
export const HINT_PANEL_W = "w-[220px]";

// Tooltip-like surfaces share placement (`panel-placement`), the box above, and the timing and
// animation below, matching the app's ordinary tooltip. The close grace is not zero: nested hovers
// (mark → list → role name → capability panel) rely on the panel surviving the gap the pointer crosses.
export const HINT_OPEN_DELAY_MS = TOOLTIP_DELAY_MS;
export const HINT_CLOSE_GRACE_MS = TOOLTIP_CLOSE_GRACE_MS;

// Entrance and exit animations at `--dur-base`, keyed off `data-state` like Radix's, so hand-placed
// panels and Radix tooltips run the same keyframes. `.wks-pop` is not used because its `animation`
// shorthand would override Radix's `animate-out`. Panels that measure themselves use
// `offsetWidth`/`offsetHeight`, which the scale transform does not affect.
export const HINT_PANEL_ANIM =
  "animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 " +
  "data-[state=closed]:zoom-out-95 duration-[var(--dur-base)] ease-[var(--ease-out)]";

/** How long a hand-placed panel stays mounted after closing so its exit animation can run. Matches
 *  `--dur-base` (180ms). A test compares it against the Radix animation. */
export const HINT_EXIT_MS = 180;
