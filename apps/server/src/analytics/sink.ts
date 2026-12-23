// Page analytics registration point. Routes that observe a page view report it here. A registered
// collector decides what is recorded; without one nothing is recorded.
// Anonymous events carry the raw IP; only the collector derives a dedup key from it, and no IP is stored.

export type PageViewEvent = {
  tenant: { id: string; plan: string }
  pageId: string
} & (
  | { viewerClass: 'anon'; ip: string }
  | { viewerClass: 'member'; memberSub: string; dedupKey: string }
  | { viewerClass: 'guest'; dedupKey: string }
)

export type PageViewCollector = (event: PageViewEvent) => Promise<void>

let collector: PageViewCollector | null = null

export function registerPageViewCollector(c: PageViewCollector): void {
  collector = c
}

/** True when a collector is registered. Used to filter the admin navigation. */
export function analyticsRegistered(): boolean {
  return collector !== null
}

export async function collectPageViewEvent(event: PageViewEvent): Promise<void> {
  if (collector) await collector(event)
}
