import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, FileText, Home } from "lucide-react";
import type { Page } from "../data/queries";
import { SpaceIcon } from "../ui/SpaceIcon";
import { NewPageButton } from "../sidebar/NewPageButton";
import { MoreRow } from "../sidebar/PageTree";
import { SidebarTreeSkeleton, useDelayedFlag } from "../ui/Skeleton";

// The sidebar for a space share-link guest: a read-only page tree without member controls (space
// switcher, settings, rename/delete, draft badges). Rows come from GET /spaces/:id/pages, which checks
// FGA per page for the share link, so restricted, unpublished and private pages never appear.
export interface TreeNode {
  id: string;
  title: string;
  children: TreeNode[];
  /** An unnamed placeholder for a parent the guest cannot see. */
  placeholder?: boolean;
}

// Anchors sent beside `pages`, in the same shape as the member tree (`lazy-tree.ts`). They carry no data
// about the invisible page.
export interface GuestPlaceholder {
  token: string;
  under: string | null;
  parentToken: string | null;
  pages: Page[];
}

const byPosition = (a: Page, b: Page) => a.position - b.position;

interface TreeCtx { pages: Page[]; placeholders: GuestPlaceholder[]; anchored: Set<string> }

function pageNode(p: Page, ctx: TreeCtx): TreeNode {
  return { id: p.id, title: p.title, children: childrenOf(p.id, ctx) };
}

// Pages directly under an anchor, then deeper anchors, ordered as in the member tree.
function placeholderNode(ph: GuestPlaceholder, ctx: TreeCtx): TreeNode {
  return {
    id: `ph:${ph.token}`,
    title: "",
    placeholder: true,
    children: [
      ...[...ph.pages].sort(byPosition).map((p) => pageNode(p, ctx)),
      ...ctx.placeholders.filter((x) => x.parentToken === ph.token).map((x) => placeholderNode(x, ctx)),
    ],
  };
}

function childrenOf(parentId: string | null, ctx: TreeCtx): TreeNode[] {
  return [
    ...ctx.pages
      .filter((p) => (p.parentId ?? null) === parentId && !ctx.anchored.has(p.id))
      .sort(byPosition)
      .map((p) => pageNode(p, ctx)),
    ...ctx.placeholders
      .filter((ph) => ph.parentToken === null && ph.under === parentId)
      .map((ph) => placeholderNode(ph, ctx)),
  ];
}

// Builds the guest tree from the filtered pages plus anchors. A page whose parent is hidden sits under an
// anchor at its real depth, and the anchor reveals nothing about the hidden page. Any other page with a
// missing parent becomes a root, so no visible page is lost.
export function buildTree(pages: Page[], placeholders: GuestPlaceholder[]): TreeNode[] {
  const anchored = new Set(placeholders.flatMap((ph) => ph.pages.map((p) => p.id)));
  const ctx: TreeCtx = { pages, placeholders, anchored };
  // Anchored pages count as present so their children are not re-rooted.
  const present = new Set([...pages.map((p) => p.id), ...anchored]);
  return [
    ...pages
      .filter((p) => !anchored.has(p.id) && (p.parentId == null || !present.has(p.parentId)))
      .sort(byPosition)
      .map((p) => pageNode(p, ctx)),
    ...placeholders
      .filter((ph) => ph.parentToken === null && ph.under === null)
      .map((ph) => placeholderNode(ph, ctx)),
  ];
}

// onCreate is set only for edit-capable space links, and the server re-checks `edit` and the
// created-page cap. `error` is required so a failure cannot render as an empty tree by omission.
export function GuestSidebar({ pages, placeholders = [], loading = false, space, openId, onOpen, onCreate, homePageId, error, onRetry, onLoadMore, loadMoreCursor }: { pages: Page[]; placeholders?: GuestPlaceholder[]; loading?: boolean; space?: { name: string; iconImageUrl: string | null }; openId: string | null; onOpen: (id: string) => void; onCreate?: () => Promise<void>; homePageId?: string | null; error: boolean; onRetry?: () => void; /** set while part of the tree is unexplored. Calling it continues the walk. */ onLoadMore?: () => void | Promise<void>; /** next cursor, used to key MoreRow so it remounts and asks again after page one. */ loadMoreCursor?: string }) {
  const { t } = useTranslation();
  const showSkeleton = useDelayedFlag(loading);
  const tree = buildTree(pages, placeholders);
  const [busy, setBusy] = useState(false);
  // Keep the active row visible, e.g. a newly created page after the refetch (hence `pages` in the deps).
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!openId) return;
    navRef.current?.querySelector(`[data-page-id="${openId}"]`)?.scrollIntoView({ block: "nearest" });
  }, [openId, pages]);
  const create = async () => {
    if (!onCreate || busy) return;
    setBusy(true);
    try {
      await onCreate();
    } finally {
      setBusy(false);
    }
  };
  const heading = space?.name || t("share.spaceTitle");
  return (
    <nav ref={navRef} className="flex h-full flex-col gap-0.5 overflow-auto p-2 text-[length:var(--text-ui)]" data-testid="guest-sidebar" aria-label={heading}>
      <div className="flex items-center gap-1.5 px-1 pb-1.5 font-semibold text-foreground" data-testid="guest-space-heading">
        {space ? <SpaceIcon id={space.name} name={space.name} image={space.iconImageUrl} size={18} /> : null}
        <span className="truncate">{heading}</span>
        {onCreate && <span className="ml-auto flex flex-none"><NewPageButton onClick={() => void create()} disabled={busy} /></span>}
      </div>
      {/* Home entry, only when the server returned a viewable homePageId. */}
      {homePageId && (
        <button
          type="button"
          className={`mb-1 flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-lg border-b border-border px-2 pb-1 text-left transition-colors duration-[120ms] ${openId === homePageId ? "bg-[color-mix(in_srgb,var(--accent)_12%,var(--panel-3))] font-medium" : "hover:bg-panel-2"}`}
          data-testid="guest-sidebar-home"
          onClick={() => onOpen(homePageId)}
        >
          <Home size={14} className="flex-none text-fg-dim" />
          <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">{space ? t("spaceHome.title", { name: space.name }) : t("sidebar.home")}</span>
        </button>
      )}
      {/* A failed fetch shows an error, never the empty-space message. */}
      {error ? (
        <div className="flex flex-col items-start gap-1.5 px-1 py-2" data-testid="guest-tree-error">
          <span className="text-fg-dim">{t("share.treeError")}</span>
          {onRetry && (
            <button type="button" className="cursor-pointer rounded-md border border-border px-2 py-0.5 text-foreground hover:bg-panel-2" data-testid="guest-tree-retry" onClick={onRetry}>
              {t("share.treeRetry")}
            </button>
          )}
        </div>
      ) : loading ? (
        // The skeleton is delayed so a fast fetch shows nothing.
        showSkeleton ? <SidebarTreeSkeleton testid="guest-sidebar-skeleton" /> : null
      ) : tree.length === 0 ? (
        <div className="px-1 py-2 text-fg-dim" data-testid="guest-sidebar-empty">{t("share.spaceEmpty")}</div>
      ) : (
        tree.map((n) => <GuestNode key={n.id} node={n} depth={0} openId={openId} onOpen={onOpen} />)
      )}
      {/* Loads the next batch automatically through the shared MoreRow, which listens for scroll, keyboard
          and pointer activity on the `guest-sidebar` container. Keyed on the cursor because MoreRow
          fires only once per mount. */}
      {onLoadMore && <MoreRow key={loadMoreCursor} enabled={false} onVisible={onLoadMore} hostTestId="guest-sidebar" />}
    </nav>
  );
}

function GuestNode({ node, depth, openId, onOpen }: { node: TreeNode; depth: number; openId: string | null; onOpen: (id: string) => void }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(true);
  const hasChildren = node.children.length > 0;
  if (node.placeholder) {
    // One fixed label for every cause (draft, private, restricted), as in the member tree. It only expands,
    // since there is nothing to open.
    return (
      <div>
        <div className="flex items-center gap-1" style={{ paddingLeft: `${depth * 12 + 4}px` }} data-testid="guest-tree-placeholder">
          <button
            type="button"
            className="flex-none rounded p-0.5 text-fg-dim hover:text-foreground"
            onClick={() => setExpanded((e) => !e)}
            aria-label={expanded ? t("sidebar.collapse") : t("sidebar.expand")}
          >
            <ChevronRight size={12} className={expanded ? "rotate-90 transition-transform" : "transition-transform"} />
          </button>
          <span className="truncate py-1 pr-1 italic text-fg-dim">{t("sidebar.placeholderPage")}</span>
        </div>
        {expanded && node.children.map((c) => <GuestNode key={c.id} node={c} depth={depth + 1} openId={openId} onOpen={onOpen} />)}
      </div>
    );
  }
  return (
    <div>
      <div
        className={`flex items-center gap-1 rounded ${openId === node.id ? "bg-[color-mix(in_srgb,var(--accent)_12%,var(--panel-3))] font-medium" : "hover:bg-panel-2"}`}
        style={{ paddingLeft: `${depth * 12 + 4}px` }}
      >
        {hasChildren ? (
          <button type="button" className="flex-none rounded p-0.5 text-fg-dim hover:text-foreground" onClick={() => setExpanded((e) => !e)} aria-label={expanded ? t("sidebar.collapse") : t("sidebar.expand")}>
            <ChevronRight size={12} className={expanded ? "rotate-90 transition-transform" : "transition-transform"} />
          </button>
        ) : (
          <span className="w-[18px] flex-none" />
        )}
        <button
          type="button"
          data-testid="guest-tree-page"
          data-page-id={node.id}
          className="flex min-w-0 flex-1 items-center gap-1.5 truncate py-1 pr-1 text-left"
          onClick={() => onOpen(node.id)}
        >
          <FileText size={13} className="flex-none text-fg-dim" />
          <span className="truncate">{node.title || t("common.untitled")}</span>
        </button>
      </div>
      {hasChildren && expanded && node.children.map((c) => <GuestNode key={c.id} node={c} depth={depth + 1} openId={openId} onOpen={onOpen} />)}
    </div>
  );
}
