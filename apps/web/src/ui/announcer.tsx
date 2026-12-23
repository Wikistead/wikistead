import { useSyncExternalStore } from "react";

// Polite live region for announcements with no element of their own, such as a save bar disappearing.
// Not for toasts (Sonner has its own region, so they would be read twice) or persistent errors.

type Listener = () => void;
let current = { text: "", tick: 0 };
const listeners = new Set<Listener>();

/** Say `message` to assistive technology, politely (after the current speech finishes). */
export function announce(message: string): void {
  // The tick lets an identical message be announced again, since unchanged text is not re-read.
  current = { text: message, tick: current.tick + 1 };
  for (const l of listeners) l();
}

const subscribe = (l: Listener) => {
  listeners.add(l);
  return () => { listeners.delete(l); };
};
const snapshot = () => current;

/** Mount once at the app root. Visually hidden and always in the DOM, so the region is registered early. */
export function LiveAnnouncer() {
  const { text, tick } = useSyncExternalStore(subscribe, snapshot, snapshot);
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="live-announcer"
      className="sr-only"
    >
      {/* Alternate between two text nodes so an identical repeat still mutates the region. */}
      <span key={tick % 2}>{text}</span>
    </div>
  );
}
