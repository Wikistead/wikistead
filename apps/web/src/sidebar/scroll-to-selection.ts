/**
 * When the sidebar scrolls the open page's row into view: when the selection changes, or the row
 * appears or is pushed down by an insertion. Not on every tree change, so paging never pulls the
 * user back.
 */
export type ScrollMemory = {
  selection: string | null;
  rowWasPresent: boolean;
  rowPosition: string | null;
};

export const NO_SCROLL_YET: ScrollMemory = { selection: null, rowWasPresent: false, rowPosition: null };

export type ScrollDecision = { scroll: boolean; next: ScrollMemory };

export type SelectionAlignment = {
  scroll: () => void | Promise<void>;
  afterLayout: () => Promise<void>;
  isVisible: () => boolean;
  isCancelled?: () => boolean;
};

/**
 * Retries across tree rebuilds, since a scroll request does not guarantee the row became visible.
 * A row already on screen is never moved, which is checked before the first scroll.
 */
export async function alignSelectedRow(
  alignment: SelectionAlignment,
  attempts = 4,
): Promise<boolean> {
  if (alignment.isVisible()) return true;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (alignment.isCancelled?.()) return false;
    await alignment.scroll();
    await alignment.afterLayout();
    if (alignment.isCancelled?.()) return false;
    if (alignment.isVisible()) return true;
  }
  return false;
}

/** Pure so the rule can be tested without rendering. */
export function decideScroll(
  memory: ScrollMemory,
  selectedId: string | null,
  rowExists: boolean,
  rowPosition = rowExists ? "present" : null,
  realignMovedRow = true,
): ScrollDecision {
  // No selection: forget everything. The next selection is a fresh event.
  if (!selectedId) return { scroll: false, next: NO_SCROLL_YET };

  // The row is not in the tree (just created, still loading, or replaced by a new window). Recording
  // the absence makes its return count as an appearance.
  if (!rowExists) {
    return { scroll: false, next: { selection: selectedId, rowWasPresent: false, rowPosition: null } };
  }

  // Same row at the same aligned position, e.g. after paging appended rows below it: do not move.
  if (memory.selection === selectedId && memory.rowWasPresent && memory.rowPosition === rowPosition) {
    return { scroll: false, next: memory };
  }
  if (memory.selection === selectedId && memory.rowWasPresent && !realignMovedRow) {
    return { scroll: false, next: { ...memory, rowPosition } };
  }

  // Selection changed, row appeared, or an insertion moved it: scroll and remember the position.
  return { scroll: true, next: { selection: selectedId, rowWasPresent: true, rowPosition } };
}

/** One branch window as the sidebar caches it (only the fields this merge uses). */
export type BranchWindow = {
  pages: readonly { id: string }[];
  nextCursor?: string | null;
  reachedWindow?: BranchWindow;
};

/** Keep a non-adjacent target window without pretending it follows the first window. */
export function mergeReachedWindow<T extends BranchWindow>(existing: T | undefined, reached: T): T & { reachedWindow?: T } {
  if (!existing) return reached as T & { reachedWindow?: T };
  const held = new Set(existing.pages.map((page) => page.id));
  if (reached.pages.every((page) => held.has(page.id))) return existing as T & { reachedWindow?: T };
  return { ...existing, reachedWindow: reached };
}

/** Rows held by a branch, with a reached window de-duplicated behind the primary run. */
export function visibleBranchPages<T extends BranchWindow>(branch: T): T["pages"] {
  if (!branch.reachedWindow) return branch.pages;
  const held = new Set(branch.pages.map((page) => page.id));
  return [...branch.pages, ...branch.reachedWindow.pages.filter((page) => !held.has(page.id))] as T["pages"];
}

/**
 * Fold a freshly painted first window into what is already loaded. The fresh window wins for the rows
 * it covers, and the loaded tail is kept only if the window's last row is found in it.
 */
export function mergePaintedWindow<T extends BranchWindow>(existing: T | undefined, fresh: T): T {
  if (!existing) return fresh;
  // No cursor means the fresh window covers the whole branch, so keeping a tail would bring back
  // deleted rows.
  if (fresh.nextCursor == null) return fresh;
  if (existing.pages.length <= fresh.pages.length) {
    return { ...fresh, reachedWindow: existing.reachedWindow } as T;
  }
  const last = fresh.pages[fresh.pages.length - 1];
  if (!last) return fresh;
  const at = existing.pages.findIndex((p) => p.id === last.id);
  // The fresh window's end is not in the held copy, so the tail cannot be placed. Take the fresh answer.
  if (at < 0) return fresh;
  const tail = existing.pages.slice(at + 1);
  if (tail.length === 0) return fresh;
  // Keep the existing cursor: it points past the kept tail, while the fresh one would re-fetch rows
  // already on screen.
  return {
    ...fresh,
    pages: [...fresh.pages, ...tail],
    nextCursor: existing.nextCursor,
    reachedWindow: existing.reachedWindow,
  } as T;
}
