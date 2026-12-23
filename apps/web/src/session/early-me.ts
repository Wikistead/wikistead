// main.tsx starts the `/auth/me` probe before React mounts, and SessionProvider's first cookie probe
// adopts the in-flight request instead of sending its own. Adopted at most once, and a retry asks again.
let early: Promise<unknown> | null = null;

export function startEarlyMe(probe: () => Promise<unknown>): void {
  if (early) return;
  early = probe();
  // The adopter observes the outcome. Never surface an unhandled rejection if nobody adopts it.
  early.catch(() => {});
}

export function takeEarlyMe<T>(): Promise<T> | null {
  const p = early as Promise<T> | null;
  early = null;
  return p;
}
