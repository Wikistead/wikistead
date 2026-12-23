// Saves a checkbox ticked on the rendered page. The flip goes into the live doc, then a request
// publishes it, which succeeds only once persisted. So: wait for the socket, and retry
// `task_not_stored` (409) while the collab server is still writing. One shared budget.
import type { Liveness } from "./collab";

/** How long a tick may stay unsaved before it is reverted. */
export const TASK_SAVE_BUDGET_MS = 10_000;
/** Pause between requests. */
export const TASK_SAVE_RETRY_MS = 300;

/** One checkbox click. */
export interface TaskFlip {
  /** Write the flip into the live doc, waiting for a connection if needed. Rejects with
   *  `TaskNotStoredError` on timeout. */
  apply(): Promise<void>;
  /** A later click on the same box took over. */
  superseded(): boolean;
  /** Called before a retry. */
  retrying?(): void;
}

/** Client-side `task_not_stored`, shaped like the server's 409. */
export class TaskNotStoredError extends Error {
  readonly status = 409;
  readonly code = "task_not_stored";
  constructor() { super("the flip never reached the server"); }
}

const isNotStored = (e: unknown): boolean => {
  // Structural check: Vite dev can load ApiError twice.
  const err = e as { status?: number; code?: string } | null;
  return err?.status === 409 && err.code === "task_not_stored";
};
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Resolves when stored or superseded. The flip is written synchronously when connected, so document
 * and request leave on the click frame.
 */
export async function saveTaskToggle(flip: TaskFlip, post: () => Promise<unknown>): Promise<void> {
  const deadline = Date.now() + TASK_SAVE_BUDGET_MS;
  try {
    await flip.apply();
  } catch (e) {
    if (flip.superseded()) return; // page went away
    throw e;
  }
  for (;;) {
    if (flip.superseded()) return;
    try {
      await post();
      return;
    } catch (e) {
      if (flip.superseded()) return;
      if (!isNotStored(e) || Date.now() >= deadline) throw e;
    }
    // Retry only `task_not_stored`, for the newest click. Other boxes' flips may be folded by this one;
    // their requests get `task_burst`, which hosts treat as saved.
    flip.retrying?.();
    await pause(TASK_SAVE_RETRY_MS);
  }
}

/** Liveness for code that waits for it. */
export interface LivenessGate {
  set(state: Liveness): void;
  /** False on timeout, teardown, or a state waiting can't fix. */
  whenLive(timeoutMs: number): Promise<boolean>;
  /** Connection gone, so release waiters. */
  close(): void;
}

// Edit access lost, or a slot must be freed.
const isFinal = (s: Liveness) => !s.live && (s.reason === "read-only" || s.reason === "at-capacity");

export function createLivenessGate(): LivenessGate {
  let state: Liveness = { live: false, reason: "connecting" };
  const waiters = new Set<(ok: boolean) => void>();
  const settle = (ok: boolean) => {
    const all = [...waiters];
    waiters.clear();
    for (const w of all) w(ok);
  };
  return {
    set(next) {
      state = next;
      if (next.live) settle(true);
      else if (isFinal(next)) settle(false);
    },
    whenLive(timeoutMs) {
      if (state.live) return Promise.resolve(true);
      if (isFinal(state)) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const done = (ok: boolean) => { clearTimeout(timer); waiters.delete(done); resolve(ok); };
        const timer = setTimeout(() => done(false), timeoutMs);
        waiters.add(done);
      });
    },
    close() {
      state = { live: false, reason: "connecting" };
      settle(false);
    },
  };
}
