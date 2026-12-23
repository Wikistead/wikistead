import { useSyncExternalStore } from "react";

// The "unpublished changes" flag, so Publish enables as soon as the draft diverges. Outside React
// state: only the publish control subscribes, so typing re-renders neither editor nor host (which
// would disturb presence). The server's has_unpublished_changes stays authoritative.
export interface DirtySignal {
  get(): boolean;
  set(v: boolean): void;
  subscribe(cb: () => void): () => void;
}

export function createDirtySignal(): DirtySignal {
  let value = false;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(v) { if (v !== value) { value = v; subs.forEach((s) => s()); } },
    subscribe(cb) { subs.add(cb); return () => subs.delete(cb); },
  };
}

const NOOP: DirtySignal = { get: () => false, set: () => {}, subscribe: () => () => {} };

// Without a signal (e.g. guests) this is a stable false.
export function useDirty(signal?: DirtySignal): boolean {
  const sig = signal ?? NOOP;
  return useSyncExternalStore(sig.subscribe, sig.get, sig.get);
}
