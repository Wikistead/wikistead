import { useEffect, useRef, useState } from "react";

// Keeps an off-canvas drawer mounted while its exit animation runs, exposing `data-state` as Radix
// does. Separate from `useHintPresence` so drawers (`--dur-slow`) and hover panels can be tuned
// independently.
export const DRAWER_EXIT_MS = 240; // tokens.css --dur-slow: "larger surfaces: panels"

export function useDrawerPresence(open: boolean): { present: boolean; state: "open" | "closed" } {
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
      timer.current = setTimeout(() => { timer.current = null; setClosing(false); }, DRAWER_EXIT_MS);
    }
    was.current = open;
  }, [open]);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  return { present: open || closing, state: open ? "open" : "closed" };
}
