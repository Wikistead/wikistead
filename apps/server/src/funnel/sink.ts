// Acquisition funnel hook: the server reports share-link visits and a registered collector counts
// them. Nothing is added to the browser.
//
// The report call takes no arguments, so a collector cannot store a visitor id, tenant, page or IP.
// The counters stay daily totals. By default no collector is registered.

export interface FunnelCollector {
  /** A visitor got in through a share link (a guest token was minted). */
  linkVisit(): void
}

let collector: FunnelCollector | null = null

export function registerFunnelCollector(c: FunnelCollector): void {
  collector = c
}

/** For tests: restore the default. Module state is per test file. */
export function resetFunnelCollector(): void {
  collector = null
}

/** Is a funnel collector registered? */
export function funnelRegistered(): boolean {
  return collector !== null
}

// Never throws or awaits, so counting cannot fail a share-link exchange.
export function reportLinkVisit(): void {
  try { collector?.linkVisit() } catch { /* ignore collector errors */ }
}
