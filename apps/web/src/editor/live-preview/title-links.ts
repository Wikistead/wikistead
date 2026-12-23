// Matches body text against page titles and returns ranges to link. No authorization here: the caller
// passes only titles the viewer can see.

export interface TitleEntry {
  readonly title: string;
  readonly pageId: string;
}
export interface TitleMatch {
  readonly from: number;
  readonly to: number;
  readonly pageId: string;
  readonly title: string;
}

const isWordChar = (c: string | undefined): boolean => !!c && /[\p{L}\p{N}_]/u.test(c);
// CJK titles match as substrings. Latin titles need word boundaries ("cat" not in "concatenate").
const hasCjk = (s: string): boolean => /[぀-ヿ㐀-鿿ｦ-ﾟ]/u.test(s);

export interface MatchOpts {
  readonly minLen?: number; // min latin title length (default 4, avoids words like "the")
  readonly minCjkLen?: number; // min CJK title length (default 2)
  readonly stopWords?: ReadonlySet<string>; // tenant stop list (lower-cased), never linkified
  readonly firstPerPage?: boolean; // link only the first occurrence of each page (default true)
  readonly selfPageId?: string; // the page being rendered, whose own title never links
}

// Non-overlapping ranges in order. Longer titles win.
export function matchTitleLinks(text: string, dict: readonly TitleEntry[], opts: MatchOpts = {}): TitleMatch[] {
  const minLen = opts.minLen ?? 4;
  const minCjkLen = opts.minCjkLen ?? 2;
  const firstPerPage = opts.firstPerPage ?? true;
  const stop = opts.stopWords;

  const entries = dict
    .map((e) => ({ ...e, t: e.title.trim() }))
    .filter((e) => {
      if (!e.t) return false;
      if (opts.selfPageId && e.pageId === opts.selfPageId) return false; // no self-link
      if (stop?.has(e.t.toLowerCase())) return false;
      return hasCjk(e.t) ? e.t.length >= minCjkLen : e.t.length >= minLen;
    })
    .sort((a, b) => b.t.length - a.t.length); // longest first

  const claimed = new Array<boolean>(text.length).fill(false);
  const seenPage = new Set<string>();
  const lower = text.toLowerCase();
  const matches: TitleMatch[] = [];

  for (const e of entries) {
    if (firstPerPage && seenPage.has(e.pageId)) continue;
    const needle = e.t.toLowerCase();
    const cjk = hasCjk(e.t);
    let idx = lower.indexOf(needle);
    while (idx !== -1) {
      const to = idx + needle.length;
      const boundaryOk = cjk || (!isWordChar(text[idx - 1]) && !isWordChar(text[to]));
      let overlaps = false;
      for (let i = idx; i < to; i++) if (claimed[i]) { overlaps = true; break; }
      if (boundaryOk && !overlaps) {
        matches.push({ from: idx, to, pageId: e.pageId, title: e.t });
        for (let i = idx; i < to; i++) claimed[i] = true;
        seenPage.add(e.pageId);
        if (firstPerPage) break; // this page is done
      }
      idx = lower.indexOf(needle, to);
    }
  }
  return matches.sort((a, b) => a.from - b.from);
}
