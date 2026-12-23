// Whether a local edit hasn't reached the collab server. The provider's `hasUnsyncedChanges`
// (@hocuspocus/provider 2.15.3) resets to 1 on open, can go negative and toggles per keystroke, so we
// latch on local updates, clear on `n <= 0`, and expose `latch && !live`.
import { createDirtySignal, type DirtySignal } from "./dirtySignal";
import { useEffect, useSyncExternalStore } from "react";

/** For the not-live toast. `dirtySignal` instead tracks divergence from published. */
export type UnsyncedSignal = DirtySignal;

export function createUnsyncedSignal(): UnsyncedSignal {
  // Reuses the notify-on-change store.
  return createDirtySignal();
}

/** Stable false without a signal. */
export function useUnsynced(signal?: UnsyncedSignal): boolean {
  return useSyncExternalStore(
    signal?.subscribe ?? NOOP.subscribe,
    signal?.get ?? NOOP.get,
    signal?.get ?? NOOP.get,
  );
}
const NOOP: UnsyncedSignal = { get: () => false, set: () => {}, subscribe: () => () => {} };

/**
 * Warn before an unload would drop unacknowledged edits (the toast's "will be sent" only holds while
 * the tab is open). In-app navigation doesn't unload.
 */
export function useBeforeUnloadGuard(unsynced: boolean): void {
  useEffect(() => {
    if (!unsynced) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Chromium skips the prompt for an empty `returnValue`.
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [unsynced]);
}

/** The transition rule, pure for testing. `onChange` fires only when the value flips. */
export interface UnsyncedLatch {
  /** a local update landed */
  noteLocalUpdate(): void;
  /** provider's unacknowledged count */
  noteAck(pending: number): void;
  /** liveness changed */
  noteLive(live: boolean): void;
  /** `latch && !live` */
  readonly value: boolean;
}

export function createUnsyncedLatch(onChange: (v: boolean) => void): UnsyncedLatch {
  let latch = false;
  // Nothing pending before connecting.
  let live = false;
  let value = false;
  const recompute = () => {
    const next = latch && !live;
    if (next === value) return; // notify on real flips only
    value = next;
    onChange(value);
  };
  return {
    get value() {
      return value;
    },
    noteLocalUpdate() {
      latch = true;
      recompute();
    },
    noteAck(pending) {
      // A reconnect can push the counter below zero.
      if (pending > 0) return;
      latch = false;
      recompute();
    },
    noteLive(next) {
      live = next;
      recompute();
    },
  };
}
