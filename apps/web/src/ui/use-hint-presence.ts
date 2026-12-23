import { useEffect, useRef, useState } from "react";
import { HINT_EXIT_MS, HINT_CLOSE_GRACE_MS } from "./hint-panel";

/** Keeps a hand-placed floating panel mounted while it animates out, like Radix's presence. Returns
 *  whether to render and the `data-state` for exit styles. Re-opening during the exit cancels it,
 *  which stops nested hover panels flickering. */
export function useHintPresence(open: boolean): { present: boolean; state: "open" | "closed" } {
  const [closing, setClosing] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Tracks the previous value so mounting with `open: false` schedules no exit.
  const was = useRef(open);

  useEffect(() => {
    if (open) {
      if (timer.current) { clearTimeout(timer.current); timer.current = null; }
      setClosing(false);
    } else if (was.current) {
      setClosing(true);
      timer.current = setTimeout(() => { timer.current = null; setClosing(false); }, HINT_EXIT_MS);
    }
    was.current = open;
  }, [open]);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  return { present: open || closing, state: open ? "open" : "closed" };
}

/** Wraps an open/close setter so closing waits the shared grace (letting the pointer cross to the
 *  panel) and re-opening cancels it. Needed for controlled tooltips, whose close `TooltipRoot`
 *  cannot delay. */
export function graced(
  set: (open: boolean) => void,
  timer: { current: ReturnType<typeof setTimeout> | null },
): (open: boolean) => void {
  return (open) => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (open) return set(true);
    timer.current = setTimeout(() => { timer.current = null; set(false); }, HINT_CLOSE_GRACE_MS);
  };
}
