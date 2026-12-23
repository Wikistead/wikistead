import { Fragment, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { SELECTED_ROW } from "../ui/selected-row";
import { useTranslation } from "react-i18next";
import { Tree, type NodeApi, type NodeRendererProps, type TreeApi } from "react-arborist";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from "../components/ui/dropdown-menu";
import { ChevronRight, Copy, FilePen, FilePlus, FileText, FolderInput, Link2, Loader2, Lock, MoreHorizontal, Pencil, Pin, Plus, Share2, Snowflake, Trash2 } from "lucide-react";
import { ProgressRing } from "../app/ProgressRing";
import { cn } from "../lib/utils";
import { UNLOADED_CHILD_PREFIX, PLACEHOLDER_PREFIX, MORE_PREFIX, PLACEHOLDERS_MORE_PREFIX } from "./lazy-tree";
import { alignSelectedRow, decideScroll, NO_SCROLL_YET, type ScrollMemory } from "./scroll-to-selection";

// The page tree, shared by the member Sidebar and the public reader. It fetches nothing: whatever
// the caller passes in is what is shown, so the caller's data source is the security boundary.
/** Row height shared by tree rows, the Home entry and pinned rows (`h-7` in Sidebar.tsx). */
export const TREE_ROW_H = 28;
/** On a coarse pointer the row is a 44px touch target (the row menu buttons live inside it). */
export const TREE_ROW_H_TOUCH = 44;
function treeRowHeight(): number {
  return typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches ? TREE_ROW_H_TOUCH : TREE_ROW_H;
}

export interface PageTreeNode {
  id: string; // "page:<id>"
  name: string;
  pageId: string;
  spaceId: string;
  published: boolean;
  unpublished: boolean;
  private: boolean;
  frozen?: "full" | "guests" | null; // freeze level, which pairs a snowflake with the lock
  taskDone: number; // :::todo checkbox aggregate (taskTotal>0 → show the ring)
  taskTotal: number;
  icon?: string | null; // the published frontmatter emoji icon, which replaces the file glyph when set
  pinned?: boolean; // the current member pinned this page
  children?: PageTreeNode[];
}

/** Where the selected row sits, to tell paging after it (leave the view alone) from rows added above it. */
function rowPosition(nodes: PageTreeNode[], rowId: string, parent = ""): string | null {
  for (const [index, node] of nodes.entries()) {
    const position = parent ? `${parent}.${index}` : String(index);
    if (node.id === rowId) return position;
    if (node.children?.length) {
      const childPosition = rowPosition(node.children, rowId, position);
      if (childPosition !== null) return childPosition;
    }
  }
  return null;
}

// A callback ref, because the container mounts conditionally. react-arborist needs a pixel width.
function useSize() {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const roRef = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLElement | null) => {
    roRef.current?.disconnect();
    roRef.current = null;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ width: e.contentRect.width, height: e.contentRect.height }));
    ro.observe(el);
    roRef.current = ro;
    const r = el.getBoundingClientRect(); // seed immediately (RO may not fire synchronously)
    setSize({ width: r.width, height: r.height });
  }, []);
  return { ref, size };
}

/** Passed by context: changing NodeRow's identity would remount every row and close open menus. */
export interface DuplicatePending {
  /** A page-creating mutation is in flight, so the duplicate entry is disabled on every row. */
  busy: boolean;
  /** The page being duplicated, whose row shows the spinner (null for other creates). */
  sourcePageId: string | null;
}
const IDLE_DUPLICATE: DuplicatePending = { busy: false, sourcePageId: null };
const DuplicatePendingContext = createContext<DuplicatePending>(IDLE_DUPLICATE);

function RowDuplicatePending({ pageId }: { pageId: string }) {
  const { t } = useTranslation();
  const { sourcePageId } = useContext(DuplicatePendingContext);
  if (sourcePageId !== pageId) return null;
  return (
    <span className="mx-0.5 flex-none inline-flex items-center" role="status" aria-label={t("common.loading")} data-tip={t("common.loading")} data-testid="tree-duplicate-pending">
      <Loader2 size={12} className="animate-spin text-fg-dim motion-reduce:animate-none" />
    </span>
  );
}

function DuplicateMenuItem({ onSelect }: { onSelect: () => void }) {
  const { t } = useTranslation();
  const { busy } = useContext(DuplicatePendingContext);
  return (
    <DropdownMenuItem disabled={busy} onSelect={() => { if (!busy) onSelect(); }} data-testid="tree-duplicate-page">
      {busy ? <Loader2 size={13} className="animate-spin" /> : <Copy size={13} />} {t("page.duplicatePage")}
    </DropdownMenuItem>
  );
}

/** Menu blocks with separators between non-empty ones, as in OverflowMenu. */
function MenuGroups({ groups }: { groups: ReactNode[][] }) {
  const filled = groups.map((g) => g.filter(Boolean)).filter((g) => g.length > 0);
  return (
    <>
      {filled.map((g, i) => (
        <Fragment key={i}>
          {i > 0 && <DropdownMenuSeparator data-testid="page-menu-separator" />}
          {g}
        </Fragment>
      ))}
    </>
  );
}

/** One level's indent step in px, as given to react-arborist. The row recomputes the real value. */
export const TREE_INDENT = 14;
/** Past this level a compact tree uses TREE_INDENT_DEEP so names keep room. */
const TREE_COMPACT_FULL_LEVELS = 4;
const TREE_INDENT_DEEP = 4;
export function treeIndentFor(level: number, compact: boolean): number {
  if (!compact || level <= TREE_COMPACT_FULL_LEVELS) return level * TREE_INDENT;
  return TREE_COMPACT_FULL_LEVELS * TREE_INDENT + (level - TREE_COMPACT_FULL_LEVELS) * TREE_INDENT_DEEP;
}
function prefersCompactTree(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse), (max-width: 767.98px)").matches;
}

// Shared hover-button look. focus-visible gives keyboard users the same cue.
const ROW_BTN = "touch-hit flex cursor-pointer rounded-sm p-0.5 text-fg-dim outline-none transition-colors duration-[120ms] hover:bg-border hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";

/**
 * Loads the branch's next page. The member tree passes `enabled` so it fetches on mount. Otherwise a
 * deep-linked user could land past the gap and the middle would never load. The guest tree is not
 * virtualised, so it passes false and relies on the interaction listeners below.
 */
function TreeLoadingRow() {
  const { t } = useTranslation();
  return (
    <div
      className="flex h-full items-center gap-2 px-3"
      data-testid="tree-branch-loading"
      role="status"
      aria-label={t("common.loading")}
    >
      <span className="size-3.5 flex-none animate-pulse rounded-sm bg-border motion-reduce:animate-none" />
      <span className="h-2.5 w-2/3 animate-pulse rounded-full bg-border motion-reduce:animate-none" />
    </div>
  );
}

// Shared by the member tree and the guest tree (GuestSidebar) so both use the same mechanism.
// `hostTestId` names the container whose scroll/keyboard events this row listens to.
export function MoreRow({ enabled, onVisible, hostTestId = "page-tree" }: { enabled: boolean; onVisible: () => void | Promise<void>; hostTestId?: string }) {
  const { t } = useTranslation();
  const asked = useRef(false);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(false);
  const ask = useCallback(() => {
    if (asked.current) return;
    asked.current = true;
    setLoading(true);
    void Promise.resolve(onVisible()).finally(() => setLoading(false));
  }, [onVisible]);
  useEffect(() => {
    if (enabled) {
      ask();
      return;
    }
    const host = rowRef.current?.closest<HTMLElement>(`[data-testid=${hostTestId}]`);
    if (!host) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) ask();
    };
    host.addEventListener("wheel", ask, { capture: true });
    host.addEventListener("touchmove", ask, { capture: true });
    host.addEventListener("pointerdown", ask, { capture: true });
    host.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      host.removeEventListener("wheel", ask, { capture: true });
      host.removeEventListener("touchmove", ask, { capture: true });
      host.removeEventListener("pointerdown", ask, { capture: true });
      host.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, [enabled, ask, hostTestId]);
  return (
    <div ref={rowRef} className="h-full" data-testid="tree-branch-more" data-loading={loading || undefined}>
      {/* The row height is fixed, so render the skeleton even when idle instead of an empty stripe. */}
      <div
        className="flex h-full items-center gap-2 px-3"
        data-testid={loading ? "tree-branch-more-loading" : "tree-branch-more-idle"}
        role="status"
        aria-label={t("common.loading")}
      >
        <span className="size-3.5 flex-none animate-pulse rounded-sm bg-border motion-reduce:animate-none" />
        <span className="h-2.5 w-2/3 animate-pulse rounded-full bg-border motion-reduce:animate-none" />
      </div>
    </div>
  );
}

export function PageTree({
  nodes,
  selectedId,
  onOpen,
  canEdit = false,
  openByDefault = false,
  onRowAction,
  onTogglePin,
  onMove,
  onToggleBranch,
  onLoadMore,
  onLoadMorePlaceholders,
  disableDrop,
  deleteMode = "trash_only",
  duplicatePending = IDLE_DUPLICATE,
}: {
  nodes: PageTreeNode[];
  selectedId: string | null;
  onOpen: (pageId: string) => void;
  canEdit?: boolean;
  openByDefault?: boolean; // read-only callers (public reader) expand the whole tree so it's browsable at a glance
  onRowAction?: (value: string, d: PageTreeNode) => void;
  // "Move to trash", or a typed-confirm permanent delete in a direct_only space. The server enforces it.
  deleteMode?: "trash_only" | "both" | "direct_only";
  // The row being duplicated, if any (via context, see above).
  duplicatePending?: DuplicatePending;
  // Pin/unpin is personal, so it is not canEdit-gated. Ref-routed like onRowAction.
  onTogglePin?: (d: PageTreeNode) => void;
  // Tells a lazy caller which row opened or closed so it can fetch that branch.
  onToggleBranch?: (pageId: string, open: boolean) => void;
  /** The `more:` row asks for the branch's next page when it scrolls into view. */
  onLoadMore?: (parentId: string | null) => void | Promise<void>;
  /** The `ph-more:` row asks for the branch's next placeholder walk step. */
  onLoadMorePlaceholders?: (parentId: string | null) => void | Promise<void>;
  onMove?: (args: { dragIds: string[]; parentId: string | null; index: number }) => void;
  disableDrop?: (args: { parentNode: NodeApi<PageTreeNode> | null; dragNodes: NodeApi<PageTreeNode>[] }) => boolean;
}) {
  const { t } = useTranslation();
  const { ref: treeBox, size } = useSize();
  const treeHostRef = useRef<HTMLDivElement | null>(null);
  const attachTreeBox = useCallback((el: HTMLDivElement | null) => {
    treeHostRef.current = el;
    treeBox(el);
  }, [treeBox]);
  // Keep the active row visible. Keying on `nodes` would pull the user back on every paging append,
  // so scroll only when the selection changes, first appears, or is moved by rows loaded above it.
  const treeRef = useRef<TreeApi<PageTreeNode> | null>(null);
  const selectedRowPosition = useMemo(
    () => (selectedId ? rowPosition(nodes, `page:${selectedId}`) : null),
    [nodes, selectedId],
  );
  // The rule lives in `decideScroll`. A row that disappears and returns counts as a new appearance.
  const scrollMemoryRef = useRef<ScrollMemory>(NO_SCROLL_YET);
  const readerMovedRef = useRef(false);
  const previousSelectionRef = useRef(selectedId);
  if (previousSelectionRef.current !== selectedId) {
    previousSelectionRef.current = selectedId;
    readerMovedRef.current = false;
  }
  useEffect(() => {
    const { scroll, next } = decideScroll(
      scrollMemoryRef.current,
      selectedId,
      selectedRowPosition !== null,
      selectedRowPosition,
      !readerMovedRef.current,
    );
    if (!scroll || !selectedId) {
      scrollMemoryRef.current = next;
      return;
    }
    let cancelled = false;
    const afterLayout = () => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    void alignSelectedRow({
      // "smart" makes the minimal move to bring the row into view. Already-visible rows are skipped
      // by `alignSelectedRow`'s `isVisible()` check.
      scroll: async () => { await treeRef.current?.scrollTo(`page:${selectedId}`, "smart"); },
      afterLayout,
      isCancelled: () => cancelled,
      isVisible: () => {
        const row = treeHostRef.current?.querySelector<HTMLElement>("[data-testid=tree-page][data-selected]");
        if (!row) return false;
        let scroller: HTMLElement | null = row.parentElement;
        while (scroller && scroller !== treeHostRef.current && scroller.scrollHeight <= scroller.clientHeight + 4) {
          scroller = scroller.parentElement;
        }
        const rowRect = row.getBoundingClientRect();
        const boxRect = (scroller ?? treeHostRef.current)?.getBoundingClientRect();
        return !!boxRect && rowRect.top >= boxRect.top - 1 && rowRect.bottom <= boxRect.bottom + 1;
      },
    }).then((aligned) => {
      if (aligned && !cancelled) scrollMemoryRef.current = next;
    });
    return () => { cancelled = true; };
  }, [selectedId, selectedRowPosition]);

  // Route the row action through a ref: if NodeRow's identity changed, react-arborist would remount
  // every row and Radix would close any open menu.
  const onRowActionRef = useRef(onRowAction);
  onRowActionRef.current = onRowAction;
  // Same ref pattern for the pin toggle.
  const onTogglePinRef = useRef(onTogglePin);
  onTogglePinRef.current = onTogglePin;
  // Same ref pattern.
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;
  const onLoadMorePlaceholdersRef = useRef(onLoadMorePlaceholders);
  onLoadMorePlaceholdersRef.current = onLoadMorePlaceholders;
  const onToggleBranchRef = useRef(onToggleBranch);
  onToggleBranchRef.current = onToggleBranch;
  // Same ref pattern for `onOpen`: Sidebar passes it inline and re-renders when a create starts.
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  // Records manual scrolling so the realignment effect below does not pull the user back.
  const markReaderInteraction = useCallback(() => {
    readerMovedRef.current = true;
  }, []);

  const NodeRow = useCallback(({ node, style, dragHandle }: NodeRendererProps<PageTreeNode>) => {
    const d = node.data;
    // Synthetic rows from a lazy branch: not pages, so no open, menu, drag or pin.
    if (d.id.startsWith(UNLOADED_CHILD_PREFIX)) {
      // Shown briefly between expanding a row and its branch arriving.
      return <TreeLoadingRow />;
    }
    if (d.id.startsWith(MORE_PREFIX)) {
      // `more:<parent>:<cursor>`: the cursor is part of the id so each page mounts a fresh row.
      // Parent ids are uuids without colons, so the first segment is the parent.
      const parentId = d.id.slice(MORE_PREFIX.length).split(":")[0]!;
      return (
        <MoreRow
          key={d.id}
          // Always eager (see MoreRow).
          enabled
          onVisible={() => onLoadMoreRef.current?.(parentId === "root" ? null : parentId)}
        />
      );
    }
    if (d.id.startsWith(PLACEHOLDERS_MORE_PREFIX)) {
      // More hidden territory remains. Same row and cursor-in-id scheme as MORE_PREFIX.
      const parentId = d.id.slice(PLACEHOLDERS_MORE_PREFIX.length).split(":")[0]!;
      return (
        <MoreRow
          key={d.id}
          // Always eager (see MoreRow).
          enabled
          onVisible={() => onLoadMorePlaceholdersRef.current?.(parentId === "root" ? null : parentId)}
        />
      );
    }
    if (d.id.startsWith(PLACEHOLDER_PREFIX)) {
      // One unnamed label for every cause (private, draft, restricted) so they cannot be told apart.
      // Expandable only, and its children are already loaded.
      return (
        <div className="flex h-full w-full min-w-0 items-center gap-1.5 px-1 select-none" data-testid="tree-placeholder">
          <span
            className="flex size-4 flex-none cursor-pointer items-center justify-center"
            onClick={(e) => { e.stopPropagation(); node.toggle(); }}
            data-testid="tree-placeholder-chevron"
          >
            <ChevronRight size={13} className={cn("text-fg-dim transition-transform duration-[120ms]", node.isOpen && "rotate-90")} />
          </span>
          {/* Same size as page names, set apart by italic and dim. */}
          <span className="truncate italic text-fg-dim">{d.name}</span>
        </div>
      );
    }
    const selected = d.pageId === selectedId;
    const hasChildren = (d.children?.length ?? 0) > 0;
    // OUTER fills react-arborist's row slot, INNER is the highlight and click target, ROW holds the
    // content. Indent is recomputed with a smaller step on narrow screens.
    const indent = typeof (style as { paddingLeft?: number }).paddingLeft === "number"
      ? treeIndentFor(node.level, prefersCompactTree())
      : 0;
    return (
      <div
        ref={dragHandle}
        className="group box-border h-full w-full min-w-0 max-w-[var(--tree-w,var(--rail-w))] overflow-hidden select-none px-1"
        data-testid="tree-page"
        data-longpress-menu="" // a long press on touch opens the row menu (ui/tooltip-host.ts)
        data-selected={selected ? "" : undefined}
        onClick={() => onOpenRef.current(d.pageId)}
      >
       <div
         // Anchored to the row: anchored to the name, the hover buttons would shrink it and close the tip.
         data-tip-if-truncated={d.name || t("common.untitled")}
         data-tip-measure="[data-testid=tree-page-name]"
         className={cn(
           "flex h-full w-full min-w-0 cursor-pointer items-center gap-1.5 overflow-hidden rounded-lg pr-2 transition-colors duration-[120ms]",
           selected
             ? SELECTED_ROW
             : "hover:bg-panel-2",
         )}
         style={{ paddingLeft: `calc(${indent}px + 0.5rem)` }} // indent shifts only the content; 8px label room
       >
        {/* 24px hit area around a 14px icon. stopPropagation keeps toggle and open separate. */}
        <span
          className={cn(
            "inline-flex h-6 w-6 flex-none items-center justify-center rounded-md -my-1.5 -mx-[5px]",
            hasChildren && "cursor-pointer hover:bg-[color-mix(in_srgb,var(--fg)_8%,transparent)]",
          )}
          data-testid="tree-expand-toggle"
          onClick={hasChildren ? (e) => { e.stopPropagation(); node.toggle(); } : undefined}
        >
          {hasChildren ? <ChevronRight size={14} className={cn("transition-transform duration-[120ms]", node.isOpen && "rotate-90")} /> : <span className="inline-block w-[14px]" />}
        </span>
        {/* Draft = FilePen, published with unpublished changes = FileText + dot overlay, clean =
            FileText. The tooltip is on a wrapping span since <svg> titles show no native tooltip. */}
        <span className="relative inline-flex flex-none items-center">
          {d.published && d.icon ? (
            <span aria-hidden="true" className="inline-flex h-[14px] w-[14px] items-center justify-center text-[13px] leading-none" data-testid="tree-page-icon">{d.icon}</span>
          ) : d.published ? (
            <FileText size={14} className="text-fg-dim" />
          ) : (
            <span className="inline-flex items-center" data-testid="tree-draft-icon" data-tip={t("sidebar.draftTitle")}>
              <FilePen size={14} className="text-fg-dim" aria-label={t("sidebar.draftTitle")} />
            </span>
          )}
          {d.published && d.unpublished ? (
            <span
              className="absolute -bottom-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-[var(--accent)] ring-1 ring-[var(--panel)]"
              data-testid="unpublished-dot"
              data-tip={t("sidebar.unpublished")}
              aria-label={t("sidebar.unpublished")}
            />
          ) : null}
        </span>
        {/* Draft titles are dimmed. */}
        <span className={cn("min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap", !d.published && "text-fg-dim")} data-testid="tree-page-name">{d.name || t("common.untitled")}</span>
        {/* Private (allowlist-only) lock. Only viewers of the page ever see the row. */}
        {d.private && <Lock size={12} className="mx-0.5 flex-none text-fg-dim" data-testid="tree-private-lock" aria-label={t("sidebar.private")} />}
        {/* Freeze badge, shown next to the lock as in the title bar. */}
        {d.frozen && (
          <span className="mx-0.5 flex-none inline-flex items-center" data-testid="tree-frozen-badge"
            data-tip={d.frozen === "full" ? t("page.frozenFull") : t("page.frozenGuests")}>
            <Snowflake size={12} className="text-fg-dim" aria-label={d.frozen === "full" ? t("page.frozenFull") : t("page.frozenGuests")} />
          </span>
        )}
        {/* Duplicate spinner, a context consumer, so NodeRow keeps its identity. */}
        <RowDuplicatePending pageId={d.pageId} />
        {/* :::todo progress ring. `animKey` lets it animate across row remounts (see ProgressRing). */}
        {d.taskTotal > 0 && <span className="mx-0.5 flex-none inline-flex items-center self-center" data-testid="tree-todo-ring"><ProgressRing done={d.taskDone} total={d.taskTotal} compact animKey={d.id} /></span>}
        {/* Pinned pages show ★ (click to unpin). Personal, so not canEdit-gated. */}
        {onTogglePinRef.current && d.pinned && (
          <span className="flex flex-none" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="flex cursor-pointer rounded-sm p-0.5 text-fg-dim transition-colors duration-[120ms] hover:bg-border hover:text-foreground"
              data-tip={t("sidebar.unpin")}
              aria-label={t("sidebar.unpin")}
              aria-pressed
              data-testid="tree-pin-toggle"
              onClick={() => onTogglePinRef.current!(d)}
            >
              <Pin size={13} className="fill-current" />
            </button>
          </span>
        )}
        {/* Row menu: canEdit actions, Copy link, and Pin for unpinned pages. Rendered when any apply. */}
        {(onRowActionRef.current || (onTogglePinRef.current && !d.pinned)) && (
          // Collapsed to zero width when idle so the title has more room, with `-ml-1.5` cancelling the gap.
          <span
            className={cn(
              "grid transition-[grid-template-columns,margin] duration-[120ms] motion-reduce:transition-none",
              "grid-cols-[0fr] -ml-1.5",
              "group-hover:grid-cols-[1fr] group-hover:ml-0",
              "group-focus-within:grid-cols-[1fr] group-focus-within:ml-0",
              "has-[[aria-expanded=true]]:grid-cols-[1fr] has-[[aria-expanded=true]]:ml-0",
              // Touch screens have no hover, so the menu is always shown.
              "[@media(hover:none)]:grid-cols-[1fr] [@media(hover:none)]:ml-0",
              selected && "!grid-cols-[1fr] !ml-0",
            )}
            data-testid="tree-row-menu"
            onClick={(e) => e.stopPropagation()}
          >
           <span className="flex gap-0.5 overflow-hidden">
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger className={ROW_BTN} aria-label={t("sidebar.pageActions")} data-tip={t("sidebar.pageActions")} data-testid="page-actions"><MoreHorizontal size={14} /></DropdownMenuTrigger>
              <DropdownMenuContent align="start" data-testid="page-menu">
                {/* On touch a long press opens this menu, so it leads with the page's full name. */}
                <DropdownMenuLabel className="hidden max-w-[16rem] whitespace-normal break-words [@media(pointer:coarse)]:block" data-testid="page-menu-name">{d.name || t("common.untitled")}</DropdownMenuLabel>
                {/* A direct_only space has no trash, so it offers permanent delete instead. */}
                <MenuGroups groups={[
                  [
                    onTogglePinRef.current && !d.pinned && (
                      <DropdownMenuItem key="pin" onSelect={() => onTogglePinRef.current!(d)} data-testid="tree-pin-menu-item"><Pin size={13} /> {t("sidebar.pin")}</DropdownMenuItem>
                    ),
                    canEdit && onRowActionRef.current && (
                      <DropdownMenuItem key="subpage" onSelect={() => onRowActionRef.current!("subpage", d)} data-testid="add-subpage"><FilePlus size={13} /> {t("sidebar.addSubpage")}</DropdownMenuItem>
                    ),
                  ],
                  [
                    // Copying a link changes nothing, so every member with a row menu gets it.
                    onRowActionRef.current && (
                      <DropdownMenuItem key="copyLink" onSelect={() => onRowActionRef.current!("copyLink", d)} data-testid="tree-copy-link"><Link2 size={13} /> {t("sidebar.copyLink")}</DropdownMenuItem>
                    ),
                    canEdit && onRowActionRef.current && (
                      <DropdownMenuItem key="share" onSelect={() => onRowActionRef.current!("share", d)} data-testid="tree-share"><Share2 size={13} /> {t("sidebar.share")}</DropdownMenuItem>
                    ),
                  ],
                  canEdit && onRowActionRef.current ? [
                    <DropdownMenuItem key="rename" onSelect={() => onRowActionRef.current!("rename", d)} data-testid="tree-rename"><Pencil size={13} /> {t("sidebar.rename")}</DropdownMenuItem>,
                    <DuplicateMenuItem key="duplicate" onSelect={() => onRowActionRef.current!("duplicate", d)} />,
                    <DropdownMenuItem key="move" onSelect={() => onRowActionRef.current!("move", d)} data-testid="tree-move"><FolderInput size={13} /> {t("sidebar.move")}</DropdownMenuItem>,
                  ] : [],
                  canEdit && onRowActionRef.current ? [
                    deleteMode === "direct_only"
                      ? <DropdownMenuItem key="deleteForever" onSelect={() => onRowActionRef.current!("deleteForever", d)} data-danger="" variant="destructive" data-testid="tree-delete-forever"><Trash2 size={13} /> {t("sidebar.deleteForever")}</DropdownMenuItem>
                      : <DropdownMenuItem key="delete" onSelect={() => onRowActionRef.current!("delete", d)} data-danger="" variant="destructive" data-testid="tree-trash"><Trash2 size={13} /> {t("sidebar.delete")}</DropdownMenuItem>,
                  ] : [],
                ]} />
              </DropdownMenuContent>
            </DropdownMenu>
            {/* "+" adds a child page. A real button, so Tab reaches it and focus-within reveals it. */}

            {canEdit && onRowActionRef.current && (
              <button
                type="button"
                className={ROW_BTN}
                aria-label={t("sidebar.addChild")}
                data-tip={t("sidebar.addChild")}
                data-testid="tree-add-child"
                onClick={() => onRowActionRef.current!("subpage", d)}
              >
                <Plus size={14} />
              </button>
            )}
           </span>
          </span>
        )}
       </div>
      </div>
    );
  }, [selectedId, canEdit, t, deleteMode]);

  return (
    // --tree-w caps react-arborist's drag preview, a row cloned into a full-width fixed overlay.
    <div
      ref={attachTreeBox}
      className="min-h-0 min-w-0 flex-1 overflow-y-auto"
      data-testid="page-tree"
      style={{ "--tree-w": `${size.width || 260}px` } as React.CSSProperties}
      onWheelCapture={markReaderInteraction}
      onTouchMoveCapture={markReaderInteraction}
      onPointerDownCapture={markReaderInteraction}
      onKeyDownCapture={(event) => {
        if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) {
          markReaderInteraction();
        }
      }}
    >
      <DuplicatePendingContext.Provider value={duplicatePending}>
        <Tree<PageTreeNode>
          ref={treeRef}
          className="!overflow-x-hidden"
          // react-arborist forces a content min-width on row wrappers. Override to 0 so names truncate.
          rowClassName="!min-w-0"
          data={nodes}
          idAccessor="id"
          childrenAccessor="children"
          openByDefault={openByDefault}
          width={size.width || 260}
          height={size.height || 400}
          indent={TREE_INDENT}
          rowHeight={treeRowHeight()}
          selection={selectedId ? `page:${selectedId}` : undefined}
          disableMultiSelection
          disableDrag={!canEdit}
          disableDrop={disableDrop ?? (() => true)}
          onMove={onMove}
          onActivate={(n: NodeApi<PageTreeNode>) => { if (n.data.pageId) onOpen(n.data.pageId); }}
          // Tell the lazy caller which branch toggled. The direction is read from the node afterwards.
          onToggle={(id: string) => {
            if (!id.startsWith("page:")) return;
            const open = treeRef.current?.get(id)?.isOpen ?? true;
            onToggleBranchRef.current?.(id.slice(5), open);
          }}
        >
          {NodeRow}
        </Tree>
      </DuplicatePendingContext.Provider>
    </div>
  );
}
