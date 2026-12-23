// Member activity: reported by the server and recorded only when a collector is registered, like ./funnel/sink.ts.
// The report has the workspace and member subject of a resolved browser session. The recorder
// keeps one last-active day per workspace and account (no time, IP, page or device), updated at most
// once per UTC day by its SQL function (migration 205). By default no collector is registered.

export interface ActivityCollector {
  /** A member's browser session was resolved for this workspace. */
  memberActive(tenantId: string, sub: string): void
}

let collector: ActivityCollector | null = null

export function registerActivityCollector(c: ActivityCollector): void {
  collector = c
}

/** Test escape: back to the default. */
export function resetActivityCollector(): void {
  collector = null
}

/** Is an activity collector registered? */
export function activityRegistered(): boolean {
  return collector !== null
}

// Never throws and never awaits: recording must not be able to fail or slow a request.
export function reportMemberActivity(tenantId: string, sub: string): void {
  try { collector?.memberActive(tenantId, sub) } catch { /* recording must never break the product */ }
}
