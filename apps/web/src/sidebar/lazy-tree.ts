import { useMemo, useState, useCallback, useEffect, useRef } from "react";
import { useQuery, useQueries, useQueryClient } from "@tanstack/react-query";
import { mergePaintedWindow, mergeReachedWindow, visibleBranchPages } from "./scroll-to-selection";
import { apiFetch } from "../data/apiClient";
import type { Page } from "../data/queries";
import { useSession } from "../session/SessionProvider";
import type { PageTreeNode } from "./PageTree";

// The sidebar tree, loaded branch by branch. The first paint is the root branch, and every other branch
// loads when its row is expanded. Branch keys (`["pages", spaceId, "branch", parentId]`) share the
// `["pages", spaceId]` prefix, so existing space-wide invalidations still reach every loaded branch.

export interface BranchAnswer {
  pages: Page[];
  nextCursor: string | null;
  reachedWindow?: BranchAnswer;
  restarted?: boolean;
  placeholders?: { token: string; under: string | null; parentToken: string | null; pages: Page[] }[];
  /** Opaque, and present while more hidden territory remains. Sending it back continues the same walk. */
  placeholderCursor?: string;
  /** Client-side resume counter. The server reuses one cursor key for a walk's whole life, so the
   * cursor string can repeat between resumes. Folding this into the row id keeps the id changing. */
  placeholderSeq?: number;
}

interface PaintAnswer {
  branches: (BranchAnswer & { parentId: string | null })[];
}

/** Where the open row is, one level per ancestor, root-first. */
interface PathAnswer {
  levels: { parentId: string | null; cursor: string | null }[];
  exhausted: boolean;
}

const ROOT = "root";

/** Placeholder-walk cache entry. `restarted` means the same as on `BranchAnswer`: the server lost the
 * cursor and restarted the walk in-request. */
interface PlaceholderAnswer {
  placeholders: NonNullable<BranchAnswer["placeholders"]>;
  placeholderCursor?: string;
  placeholderSeq?: number;
  restarted?: boolean;
}

/** How many rows the first paint confirms per branch. */
export const PAINT_LIMIT = 30;

export function branchKey(spaceId: string, parentId: string | null): (string | null)[] {
  return ["pages", spaceId, "branch", parentId ?? ROOT];
}

/** The reach effect's "already handled" key. It includes spaceId because a page opened before its
 * space is known can have its space corrected later, and a page-only key would skip the correct space. */
export function reachedForKey(spaceId: string, openPageId: string): string {
  return `${spaceId}:${openPageId}`;
}

/**
 * `loadMore`'s merge. A restarted read replaces what is held, since appending would duplicate rows.
 * Placeholders are not carried here, since `byParent` supplies them from `placeholderQueries`.
 */
export function mergeLoadMoreAppend(have: BranchAnswer, fresh: BranchAnswer): BranchAnswer {
  if (fresh.restarted) return fresh;
  return {
    ...fresh,
    pages: [...(have.pages ?? []), ...fresh.pages],
    reachedWindow: have.reachedWindow,
  };
}

/**
 * `loadMorePlaceholders`'s merge. A restarted resume replaces what is held, as in `mergeLoadMoreAppend`.
 * `placeholderSeq` increments on every resume because the cursor string itself may not change.
 */
export function mergePlaceholderResume(have: PlaceholderAnswer, fresh: PlaceholderAnswer): PlaceholderAnswer {
  return {
    placeholders: fresh.restarted ? fresh.placeholders : [...have.placeholders, ...fresh.placeholders],
    placeholderCursor: fresh.placeholderCursor,
    placeholderSeq: (have.placeholderSeq ?? 0) + 1,
  };
}

/** One paint, then a query per expanded branch. The paint seeds the branch caches. */
export function useLazyPageTree(spaceId: string | null, openPageId: string | null) {
  const { token } = useSession();
  const qc = useQueryClient();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  const paint = useQuery({
    // Keyed on the space (keying on the open page would re-walk every ancestor on each navigation).
    queryKey: ["pages", spaceId, "paint"],
    enabled: !!spaceId,
    staleTime: 0,
    // Retry: without it a transient failure leaves an empty sidebar until reload.
    retry: 3,
    // A fresh mount (e.g. after a space change) has no answer for one render, so keep the previous one.
    placeholderData: (prev: { paintedParents: (string | null)[] } | undefined) => prev,
    queryFn: async () => {
      // ~20 rows are visible; 30 leaves headroom. The rest loads through the `more:` row.
      const qs = new URLSearchParams({ limit: String(PAINT_LIMIT) });
      const r = await apiFetch<PaintAnswer>(`/spaces/${spaceId}/pages/paint?${qs}`, token);
      const branches: PaintAnswer["branches"] = r?.branches ?? [];
      for (const b of branches) {
        const key = branchKey(spaceId!, b.parentId);
        // `placeholders` come from their own follow-up query (`placeholderQueries`). This route does not return them.
        const fresh = { pages: b.pages, nextCursor: b.nextCursor } satisfies BranchAnswer;
        // The paint always returns a branch's first window, so keep any rows loaded past it, or
        // pagination is thrown away on every navigation.
        qc.setQueryData(key, mergePaintedWindow(qc.getQueryData<BranchAnswer>(key), fresh));
      }
      return { paintedParents: branches.map((b) => b.parentId) };
    },
  });

  // Live branches: the painted ones plus every expanded row. A painted branch refetches on
  // invalidation because the query below owns its key once seeded.
  const painted = paint.data?.paintedParents ?? [];
  const wanted = useMemo(() => {
    const set = new Set<string | null>(painted);
    for (const id of expanded) set.add(id);
    return [...set];
  }, [painted, expanded]);

  const branchQueries = useQueries({
    queries: wanted.map((parentId) => ({
      queryKey: branchKey(spaceId ?? "", parentId),
      enabled: !!spaceId,
      // Not 0: a zero staleTime would refetch every freshly seeded branch on mount.
      // invalidateQueries still marks these stale.
      staleTime: 30_000,
      queryFn: async (): Promise<BranchAnswer> => {
        const qs = parentId ? `?parent=${encodeURIComponent(parentId)}` : "";
        const r = await apiFetch<BranchAnswer>(`/spaces/${spaceId}/pages/branch${qs}`, token);
        const fresh = r ?? { pages: [], nextCursor: null };
        return mergePaintedWindow(
          qc.getQueryData<BranchAnswer>(branchKey(spaceId!, parentId)),
          fresh,
        );
      },
    })),
  });

  // Placeholders are fetched separately: resolving them inside the paint would cost hundreds of tuple
  // checks. Without them a visible page under an invisible parent would be unreachable. Separate cache
  // entry, so a branch refetch cannot overwrite them.
  const placeholderQueries = useQueries({
    queries: wanted.map((parentId) => ({
      queryKey: ["pages", spaceId ?? "", "placeholders", parentId ?? ROOT],
      enabled: !!spaceId,
      staleTime: 30_000,
      queryFn: async () => {
        const qs = parentId ? `?parent=${encodeURIComponent(parentId)}` : "";
        return apiFetch<PlaceholderAnswer>(`/spaces/${spaceId}/pages/tree-placeholders${qs}`, token);
      },
    })),
  });

  const byParent = useMemo(() => {
    const m = new Map<string | null, BranchAnswer>();
    wanted.forEach((parentId, i) => {
      const d = branchQueries[i]?.data;
      if (!d) return;
      const ph = placeholderQueries[i]?.data;
      m.set(parentId, ph ? { ...d, placeholders: ph.placeholders, placeholderCursor: ph.placeholderCursor, placeholderSeq: ph.placeholderSeq } : d);
    });
    return m;
  }, [wanted, branchQueries, placeholderQueries]);

  // Pagination for the placeholder walk, merged by `mergePlaceholderResume`.
  const loadMorePlaceholders = useCallback(async (parentId: string | null) => {
    if (!spaceId) return;
    const key = ["pages", spaceId, "placeholders", parentId ?? ROOT];
    const have = qc.getQueryData<PlaceholderAnswer>(key);
    if (!have?.placeholderCursor) return;
    const qs = new URLSearchParams();
    if (parentId) qs.set("parent", parentId);
    qs.set("cursor", have.placeholderCursor);
    const r = await apiFetch<PlaceholderAnswer>(`/spaces/${spaceId}/pages/tree-placeholders?${qs}`, token);
    if (!r) return;
    qc.setQueryData<PlaceholderAnswer>(key, mergePlaceholderResume(have, r));
  }, [spaceId, token, qc]);

  const expand = useCallback((pageId: string) => {
    setExpanded((s) => (s.has(pageId) ? s : new Set([...s, pageId])));
  }, []);
  const collapse = useCallback((pageId: string) => {
    setExpanded((s) => { const n = new Set(s); n.delete(pageId); return n; });
  }, []);

  /** Loads a branch's next page into the same cache entry. */
  const loadMore = useCallback(async (parentId: string | null) => {
    if (!spaceId) return;
    const key = branchKey(spaceId, parentId);
    const have = qc.getQueryData<BranchAnswer>(key);
    if (!have?.nextCursor) return;
    const qs = new URLSearchParams();
    if (parentId) qs.set("parent", parentId);
    qs.set("cursor", have.nextCursor);
    const r = await apiFetch<BranchAnswer>(`/spaces/${spaceId}/pages/branch?${qs}`, token);
    if (!r) return;
    qc.setQueryData<BranchAnswer>(key, mergeLoadMoreAppend(have, r));
  }, [spaceId, token, qc]);

  // Reveal the open row. It may be outside a branch's first window, so `pathToPage` (view-checked)
  // returns the window holding each ancestor and only the missing ones are fetched.
  const reachedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!spaceId || !openPageId) return;
    const wantedKey = reachedForKey(spaceId, openPageId);
    if (reachedFor.current === wantedKey) return;
    const held = [...byParent.values()].some((branch) =>
      visibleBranchPages(branch).some((page) => page.id === openPageId));
    reachedFor.current = wantedKey;
    if (held) return;
    const wantedFor = openPageId;
    void (async () => {
      const r = await apiFetch<PathAnswer>(
        `/spaces/${spaceId}/pages/${encodeURIComponent(wantedFor)}/path?limit=${PAINT_LIMIT}`, token,
      );
      // A page the user cannot view returns 404 and `apiFetch` yields nothing, so leave the tree as is.
      if (!r) return;
      for (const level of r.levels) {
        // No cursor: the target is in the first window, which `branchQueries` fetches once expanded.
        if (!level.cursor) continue;
        const qs = new URLSearchParams();
        if (level.parentId) qs.set("parent", level.parentId);
        qs.set("cursor", level.cursor);
        qs.set("limit", String(PAINT_LIMIT));
        const b = await apiFetch<BranchAnswer>(`/spaces/${spaceId}/pages/branch?${qs}`, token);
        // Keep a window elsewhere in the branch as a separate reached window: replacing would drop the
        // first window, and concatenating would imply the rows are adjacent.
        if (b) {
          const key = branchKey(spaceId, level.parentId);
          qc.setQueryData(key, mergeReachedWindow(qc.getQueryData<BranchAnswer>(key), b));
        }
      }
      // Expand the chain even if the user had collapsed it. Done after the fetches so each key
      // already holds its window when its query mounts.
      const chain = r.levels.map((l) => l.parentId).filter((id): id is string => !!id);
      if (chain.length) setExpanded((prev) => new Set([...prev, ...chain]));
    })();
  }, [spaceId, openPageId, byParent, token, qc]);

  // Report a failed placeholder walk, or it looks the same as "nothing hidden here".
  const placeholdersError = placeholderQueries.some((q) => q.isError);

  return { paint, byParent, expanded, expand, collapse, loadMore, loadMorePlaceholders, placeholdersError };
}

/** The sentinel child that makes an unloaded row expandable. */
export const UNLOADED_CHILD_PREFIX = "unloaded:";
/** A placeholder row (unnamed, not openable, expandable only). */
export const PLACEHOLDER_PREFIX = "ph:";
/** The "more pages" row a branch grows when its cursor says so. */
export const MORE_PREFIX = "more:";
/** More hidden territory remains. Resumable like `MORE_PREFIX`. */
export const PLACEHOLDERS_MORE_PREFIX = "ph-more:";

/**
 * Build react-arborist nodes from the loaded branches. A row with visible children gets them or an
 * unloaded sentinel. Placeholders are unnamed rows whose visible children are already in hand.
 */
export function buildLazyNodes(args: {
  spaceId: string;
  byParent: ReadonlyMap<string | null, BranchAnswer>;
  pinnedPageIds: ReadonlySet<string>;
  placeholderName: string;
}): PageTreeNode[] {
  const { spaceId, byParent, pinnedPageIds, placeholderName } = args;

  const pageNode = (p: Page): PageTreeNode => ({
    id: `page:${p.id}`,
    name: p.title,
    pageId: p.id,
    spaceId,
    published: p.published ?? false,
    unpublished: p.hasUnpublishedChanges ?? false,
    private: p.private ?? false,
    frozen: p.frozen ?? null,
    taskDone: p.taskDone ?? 0,
    taskTotal: p.taskTotal ?? 0,
    icon: p.icon ?? null,
    pinned: pinnedPageIds.has(p.id),
    children: childrenOf(p),
  });

  // The sentinel (and so the chevron) exists only when the server reports a visible child
  // (`hasChildren`). Invisible-only children count as none.
  const childrenOf = (p: Page): PageTreeNode[] => {
    const branch = byParent.get(p.id);
    if (!branch) {
      if (!p.hasChildren) return [];
      // Visible child not yet loaded: a sentinel draws the chevron and shows briefly as a loading row.
      return [{
        id: `${UNLOADED_CHILD_PREFIX}${p.id}`, name: "", pageId: "", spaceId,
        published: true, unpublished: false, private: false, taskDone: 0, taskTotal: 0, children: [],
      }];
    }
    return assemble(branch, p.id);
  };

  const placeholderNodes = (branch: BranchAnswer, under: string | null): PageTreeNode[] => {
    const all = branch.placeholders ?? [];
    const direct = all.filter((ph) => ph.parentToken === null && ph.under === under);
    const nest = (token: string): PageTreeNode[] => {
      const kids: PageTreeNode[] = [];
      for (const ph of all) {
        if (ph.parentToken === token) {
          kids.push({
            id: `${PLACEHOLDER_PREFIX}${ph.token}`, name: placeholderName, pageId: "", spaceId,
            published: true, unpublished: false, private: false, taskDone: 0, taskTotal: 0,
            children: [...ph.pages.map(pageNode), ...nest(ph.token)],
          });
        }
      }
      return kids;
    };
    return direct.map((ph) => ({
      id: `${PLACEHOLDER_PREFIX}${ph.token}`, name: placeholderName, pageId: "", spaceId,
      published: true, unpublished: false, private: false, taskDone: 0, taskTotal: 0,
      children: [...ph.pages.map(pageNode), ...nest(ph.token)],
    }));
  };

  const assemble = (branch: BranchAnswer, parentId: string | null): PageTreeNode[] => {
    const rows = [
      ...branch.pages.map(pageNode),
      ...placeholderNodes(branch, parentId),
    ];
    if (branch.placeholderCursor) {
      // Resumable placeholder row, shaped like MORE_PREFIX: the cursor is in the id so each page gets
      // a fresh row. `placeholderSeq` is folded in too, since the cursor string may not change.
      rows.push({
        id: `${PLACEHOLDERS_MORE_PREFIX}${parentId ?? ROOT}:${branch.placeholderCursor}:${branch.placeholderSeq ?? 0}`,
        name: "", pageId: "", spaceId,
        published: true, unpublished: false, private: false, taskDone: 0, taskTotal: 0, children: [],
      });
    }
    if (branch.nextCursor) {
      // The cursor is in the id: with a fixed id the row's mount-once guard would stay spent and the
      // next page would never load.
      rows.push({
        id: `${MORE_PREFIX}${parentId ?? ROOT}:${branch.nextCursor}`, name: "", pageId: "", spaceId,
        published: true, unpublished: false, private: false, taskDone: 0, taskTotal: 0, children: [],
      });
    }
    // The order (primary, synthetic, reached) is what `afterIdForMove` relies on.
    const primary = new Set(branch.pages.map((page) => page.id));
    rows.push(...visibleBranchPages(branch)
      .filter((page) => !primary.has(page.id))
      .map(pageNode));
    return rows;
  };

  const root = byParent.get(null);
  return root ? assemble(root, null) : [];
}

/**
 * Maps a drop index within one branch to an `afterId`. Reads the branch answer directly, because
 * placeholder children have a null `parentId` and a flat list would take them for root siblings.
 */
export function afterIdForMove(args: {
  branch: BranchAnswer | undefined;
  parentPageId: string | null;
  movedId: string;
  index: number;
}): string | null {
  const { branch, parentPageId, movedId, index } = args;
  if (!branch) return null; // the branch a drop targets is already loaded by construction, so this is defensive

  // The two real-row groups, in render order. Synthetic rows between them are skipped by `real` but
  // still counted by `index`.
  const primary = branch.pages;
  const primaryIds = new Set(primary.map((p) => p.id));
  const reached = visibleBranchPages(branch).filter((p) => !primaryIds.has(p.id));
  const real = [...primary, ...reached];

  // Synthetic rows always sit between `primary` and `reached`, so their count is enough. Only this
  // branch's own top-level placeholders draw a row here, since nested ones are children of other rows.
  const direct = (branch.placeholders ?? []).filter((ph) => ph.parentToken === null && ph.under === parentPageId).length;
  const synthetic = direct + (branch.placeholderCursor ? 1 : 0) + (branch.nextCursor ? 1 : 0);

  // `index` still counts the dragged row at its old slot. Map it into `real`: unchanged in `primary`,
  // clamped to the end of `primary` inside the synthetic block, shifted back in `reached`.
  const rawPosition = index <= primary.length ? index
    : index <= primary.length + synthetic ? primary.length
    : index - synthetic;
  const clampedPosition = Math.min(Math.max(rawPosition, 0), real.length);

  // `siblings` has `movedId` removed, so a downward drag within the same parent must subtract one.
  const movedIndex = real.findIndex((p) => p.id === movedId);
  const adjustedPosition = movedIndex >= 0 && clampedPosition > movedIndex ? clampedPosition - 1 : clampedPosition;
  const siblings = real.filter((p) => p.id !== movedId);
  return adjustedPosition > 0 ? siblings[adjustedPosition - 1]?.id ?? null : null;
}

/** How many branch windows `lastVisibleChildId` reads at most (500 rows each) before settling. */
export const LAST_CHILD_MAX_WINDOWS = 40;

/**
 * The last visible child of `parentId` (null = space root), excluding `excludeId`, so "Move to…" can
 * append at the end of the destination. Walks the branch windows up to a bound, returning null when there is no
 * other visible child. Throws if a window cannot be read, so the caller can report it.
 */
export async function lastVisibleChildId(args: {
  token: string;
  spaceId: string;
  parentId: string | null;
  excludeId: string;
  fetchBranch?: (path: string, token: string) => Promise<BranchAnswer | null | undefined>;
}): Promise<string | null> {
  const get = args.fetchBranch ?? ((path: string, token: string) => apiFetch<BranchAnswer>(path, token));
  let last: string | null = null;
  let cursor: string | null = null;
  for (let i = 0; i < LAST_CHILD_MAX_WINDOWS; i++) {
    const qs = new URLSearchParams({ limit: "500" });
    if (args.parentId) qs.set("parent", args.parentId);
    if (cursor) qs.set("cursor", cursor);
    const r = await get(`/spaces/${encodeURIComponent(args.spaceId)}/pages/branch?${qs}`, args.token);
    if (!r) throw Object.assign(new Error("branch unreadable"), { status: 404 });
    for (const pg of r.pages) if (pg.id !== args.excludeId) last = pg.id;
    cursor = r.nextCursor;
    if (!cursor) break;
  }
  return last;
}
