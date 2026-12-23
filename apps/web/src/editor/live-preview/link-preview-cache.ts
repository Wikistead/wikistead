// Link-preview excerpts, one fetch per page id. A rejection is transient and evicted. A resolved
// `null` is the server's 404 (denied or missing) and is cached.

export interface LinkExcerpt {
  readonly title: string;
  readonly excerpt: string | null;
  /** The page's space name. Only members get it. It is never sent to guests. */
  readonly space?: string | null;
  /** The linked page's emoji icon, when it has one. */
  readonly icon?: string;
}

export type ExcerptFetcher = (pageId: string) => Promise<LinkExcerpt | null>;

export interface ExcerptCache {
  get(pageId: string): Promise<LinkExcerpt | null>;
  /** The settled value, if already resolved. */
  peek(pageId: string): LinkExcerpt | null | undefined;
}

export function createExcerptCache(fetcher: ExcerptFetcher): ExcerptCache {
  const pending = new Map<string, Promise<LinkExcerpt | null>>();
  const settled = new Map<string, LinkExcerpt | null>();
  return {
    get(pageId) {
      if (settled.has(pageId)) return Promise.resolve(settled.get(pageId)!);
      let p = pending.get(pageId);
      if (!p) {
        p = fetcher(pageId).then(
          (v) => { settled.set(pageId, v); pending.delete(pageId); return v; },
          () => { pending.delete(pageId); return null; }, // transient: retried on the next hover
        );
        pending.set(pageId, p);
      }
      return p;
    },
    peek(pageId) {
      return settled.has(pageId) ? settled.get(pageId)! : undefined;
    },
  };
}
