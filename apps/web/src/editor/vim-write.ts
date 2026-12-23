// `:w` publishes, which needs a live connection: wait a bounded time, else say it was not published.

/** How long a write waits for the connection. */
export const VIM_WRITE_WAIT_MS = 10_000;

export interface VimWriteDeps {
  isLive: () => boolean;
  /** False on timeout, teardown, or a state waiting can't fix. */
  whenLive: (timeoutMs: number) => Promise<boolean>;
  /** Say the page was not published. */
  notPublished: () => void;
}

/** Run `action` once live, or report failure. */
export function writeWhenLive(deps: VimWriteDeps, action: () => void): () => void {
  let waiting = false;
  return () => {
    if (deps.isLive()) { action(); return; }
    if (waiting) return; // one pending write is enough
    waiting = true;
    void deps.whenLive(VIM_WRITE_WAIT_MS).then((ok) => {
      waiting = false;
      if (ok && deps.isLive()) action();
      else deps.notPublished();
    });
  };
}
