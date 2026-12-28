import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { copyText } from "../ui/clipboard";
import { useTranslation } from "react-i18next";
import { useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { NodeApi } from "react-arborist";
import { ChevronDown, ChevronUp, FilePlus, FileText, Home, PinOff, Settings } from "lucide-react";
import { PageTree, type PageTreeNode } from "./PageTree";
import { SpaceSwitcher } from "./SpaceSwitcher";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";
import { readRecent } from "./space-recent";
import { landingSpaceTab, reachableSpaceTabs } from "../settings/space-tabs";
import { SpaceIcon } from "../ui/SpaceIcon";
import { SidebarTreeSkeleton } from "../ui/Skeleton";
import { EmptyState } from "../ui/EmptyState";
import { Button } from "../ui/Button";
import {
  useSpacesPage,
  useResolvedSpaces,
  useCreateSpace,
  useMyCapabilities,
  useCreatePage,
  useRenamePage,
  useDeletePage,
  useRestorePage,
  useDirectDeletePage,
  useMovePage,
  usePins,
  useCreatePin,
  useDeletePin,
  useReorderPins,
  usePage,
  type Page,
  type PinResourceType,
  type Space,
} from "../data/queries";
import { resolveSidebarSpace } from "./resolve-sidebar-space";
import { apiFetch } from "../data/apiClient";
import { useSession } from "../session/SessionProvider";
import { forgetLastPage } from "../app/last-page";
import { useActiveSpace } from "../app/ActiveSpace";
import { RenameDialog, ConfirmDialog } from "../ui/dialogs";
import { DeleteBacklinkWarning } from "../app/DeleteBacklinkWarning";
import { notify } from "../ui/toast";
import { problemMessage, problemToast } from "../data/problem-message";
import { ShareDialog } from "../ui/ShareDialog";
import { TemplatePickerDialog } from "./TemplatePickerDialog";
import { NewPageSplitButton } from "./NewPageButton";
import { SidebarFooter } from "./SidebarFooter";
import { MovePageDialog, moveErrorKey, type MoveSource } from "./MovePageDialog";
import { downloadSpaceExport } from "../data/exportApi";

import { useLazyPageTree, buildLazyNodes, afterIdForMove } from "./lazy-tree";
import { visibleBranchPages } from "./scroll-to-selection";

// Memoised: the route re-renders on every editor scroll tick (TOC state), and re-rendering the tree
// each time was expensive.
export const Sidebar = memo(SidebarImpl);
function SidebarImpl() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { token, canonicalOrigin, tenantId, sub } = useSession();
  const navigate = useNavigate();
  const { pageId } = useParams<{ pageId: string }>();
  const { activeSpaceId, setActiveSpaceId } = useActiveSpace();

  const spacesQ = useSpacesPage();
  const firstPage = useMemo(() => spacesQ.data?.spaces ?? [], [spacesQ.data]);

// The roster is only a first page. Spaces addressed by id (the stored choice, pins, recents) resolve
// through one batch, and the pool below merges both.
  const pinsQEarly = usePins();
  const resolveIds = useMemo(() => {
    const ids = [
      ...(activeSpaceId ? [activeSpaceId] : []),
      ...(pinsQEarly.data ?? []).filter((p) => p.resourceType === "space").map((p) => p.resourceId),
      ...readRecent(),
    ];
    return [...new Set(ids)];
  }, [activeSpaceId, pinsQEarly.data]);
  const resolveQ = useResolvedSpaces(resolveIds);
  const spaces = useMemo(() => {
    const byId = new Map<string, Space>(firstPage.map((s) => [s.id, s]));
    for (const s of Object.values(resolveQ.data ?? {})) {
      if (s && !byId.has(s.id)) byId.set(s.id, s);
    }
    return [...byId.values()];
  }, [firstPage, resolveQ.data]);

  // Active space: the stored choice, else the first space. When a page is open and there is no
  // stored choice, use the open page's space so the tree does not paint the wrong space first.
  //
  // The stored choice is trusted before `/spaces` arrives, so the tree fetch does not wait on it.
  // A stale id falls back to the first space and the effect below repairs it.
  const pageQ = usePage(pageId ?? "");
  const current = useMemo(
    () =>
      resolveSidebarSpace({
        activeSpaceId,
        pageId: pageId ?? null,
        pageQuery: { status: pageQ.status, spaceId: pageQ.data?.spaceId },
        spaces,
        resolvedActive: resolveQ.data,
      }),
    [activeSpaceId, pageId, pageQ.status, pageQ.data?.spaceId, spaces, resolveQ.data],
  );
  const currentId = current.kind === "space" ? current.id : undefined;
  // Seed/repair the stored active space (first load, or the stored one was deleted).
  useEffect(() => {
    if (current.kind === "space" && current.id !== activeSpaceId) setActiveSpaceId(current.id);
  }, [current, activeSpaceId, setActiveSpaceId]);

  // The tree is fetched branch by branch: the paint first, then each branch as its row expands.
  const lazyTree = useLazyPageTree(currentId ?? null, pageId ?? null);
  // "Loading" and "failed" must not render as "No pages yet". No `useDelayedFlag` here: there is no
  // data for this space yet (space switch carrying the old paint, or a cold mount), so without the
  // skeleton the empty state would show.
  const pagesNotYetKnown = current.kind === "space" && (lazyTree.paint.isPlaceholderData || lazyTree.paint.isLoading);
  const pagesQ = lazyTree.paint;
  // Every loaded page, flat, for the DnD guard and the move. Partial by design: the server rejects
  // what a partial view gets wrong.
  const pages = useMemo(() => {
    const out: Page[] = [];
    for (const b of lazyTree.byParent.values()) {
      out.push(...visibleBranchPages(b));
      for (const ph of b.placeholders ?? []) out.push(...ph.pages);
    }
    return out;
  }, [lazyTree.byParent]);
  const pageById = useMemo(() => new Map(pages.map((p) => [p.id, p])), [pages]);

  // The member's pins. The server list is view-checked, so rendering it as-is cannot leak a title.
  const pinsQ = pinsQEarly;
  const pins = useMemo(() => pinsQ.data ?? [], [pinsQ.data]);
  const pagePins = useMemo(() => pins.filter((p) => p.resourceType === "page"), [pins]);
  const spacePins = useMemo(() => pins.filter((p) => p.resourceType === "space"), [pins]);
  const pinnedPageIds = useMemo(() => new Set(pagePins.map((p) => p.resourceId)), [pagePins]);
  const createPin = useCreatePin();
  const deletePin = useDeletePin();
  const reorderPins = useReorderPins();

  const togglePin = useCallback((resourceType: PinResourceType, resourceId: string) => {
    const existing = pins.find((p) => p.resourceType === resourceType && p.resourceId === resourceId);
    if (existing) deletePin.mutate(existing.id, { onError: problemToast(t) });
    else
      // The server caps pins per kind, so tell the user instead of letting the click look successful.
      createPin.mutate({ resourceType, resourceId }, {
        onError: (e: unknown) =>
          notify.error((e as { code?: string })?.code === "pin_limit" ? t("toast.pinLimit") : problemMessage(e, t)),
      });
  }, [pins, createPin, deletePin, t]);

  // Reorder: swap with the neighbour and persist the full ordered id list for that type.
  const movePin = useCallback((resourceType: PinResourceType, pinId: string, dir: -1 | 1) => {
    const list = resourceType === "page" ? pagePins : spacePins;
    const i = list.findIndex((p) => p.id === pinId);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= list.length) return;
    const ids = list.map((p) => p.id);
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    reorderPins.mutate({ resourceType, orderedIds: ids }, { onError: problemToast(t) });
  }, [pagePins, spacePins, reorderPins, t]);

  const data = useMemo(() => buildLazyNodes({
    spaceId: currentId ?? "", byParent: lazyTree.byParent, pinnedPageIds,
    placeholderName: t("sidebar.placeholderPage"),
  }), [currentId, lazyTree.byParent, pinnedPageIds, t]);

  // Management actions are gated on the space capability (UI only, since the server re-checks every page).
  const currentSpace = spaces.find((s) => s.id === currentId);
  const canEdit = currentSpace?.capability === "edit" || currentSpace?.capability === "manage";
  const canManage = currentSpace?.capability === "manage";
  const canModerate = currentSpace?.canModerate === true; // a moderator reaches settings for the moderation tab only
  const canManageAccess = currentSpace?.canManageAccess === true; // an access-manager reaches settings for the Members tab
  // Settings destination from the shared resolver, absent when the user can open no tab.
  const settingsTab = landingSpaceTab(currentSpace);
  const settingsTip = settingsTab === "general" ? t("sidebar.spaceSettings")
    : settingsTab === "members" ? t("spaceSettings.members")
    : settingsTab === "moderation" ? t("moderation.title")
    : t("sidebar.spaceSettings");

  const createSpace = useCreateSpace();
  const myCaps = useMyCapabilities(); // hide the create-space entry point when refused
  const createPage = useCreatePage();
  // Duplicate progress comes from the shared createPage mutation. Every create shares it, so the guard
  // below refuses a second create of any kind, while the spinner marks only the row being duplicated.
  const createBusy = createPage.isPending === true;
  const duplicateSourceId = createBusy ? (createPage.variables?.fromPageId ?? null) : null;
  const duplicatePending = useMemo(() => ({ busy: createBusy, sourcePageId: duplicateSourceId }), [createBusy, duplicateSourceId]);
  const renamePage = useRenamePage();
  const deletePage = useDeletePage();
  const restorePage = useRestorePage();
  const directDeletePage = useDirectDeletePage();
  // The direct permanent path, offered on the row only where the space has no trash.
  const [deletingForever, setDeletingForever] = useState<{ id: string; name: string } | null>(null);
  const [moving, setMoving] = useState<MoveSource | null>(null);
  const movePage = useMovePage();

  const [renaming, setRenaming] = useState<{ pageId: string; spaceId: string; title: string } | null>(null);
  const [creatingSpace, setCreatingSpace] = useState(false);
  const [sharing, setSharing] = useState<string | null>(null);
  const [pickingTemplate, setPickingTemplate] = useState(false);
  // Space Markdown ZIP export is open to every member (the archive is view-filtered). Managers find it
  // in space settings, and the switcher keeps it for everyone else. The item spins until the download
  // starts, and 413 (over the size limit) gets its own message.
  const [exportingSpace, setExportingSpace] = useState(false);
  const exportSpace = useCallback(() => {
    if (!currentId || exportingSpace) return;
    setExportingSpace(true);
    void downloadSpaceExport(token, currentId).then((status) => {
      setExportingSpace(false);
      if (status >= 200 && status < 300) notify.success(t("export.done"));
      else notify.error(t(status === 413 ? "export.tooLarge" : "toast.actionFailed"));
    });
  }, [currentId, exportingSpace, token, t]);

  // The settings tab the switcher's "Space settings" entry (and the header gear) open, from the shared resolver.
  const openSettings = useCallback(() => {
    if (currentId && settingsTab) navigate(`/spaces/${currentId}/settings/${settingsTab}`);
  }, [currentId, settingsTab, navigate]);

  const newPage = (parentId: string | null) => {
    if (!currentId) return;
    // A new page is a draft and opens in the editor (?edit=1), since view mode would be empty.
    // A refusal shows a toast naming the reason when the server gives one.
    createPage.mutate({ spaceId: currentId, parentId, title: "Untitled" }, {
      onSuccess: (p) => p && navigate(`/p/${p.id}?edit=1`),
      onError: problemToast(t, "search.createPageFailed"),
    });
  };

  // Create from a template, then open it in edit. The server re-checks template view and destination
  // edit. The title defaults to the template name.
  const newPageFromTemplate = (templateId: string) => {
    if (!currentId) return;
    setPickingTemplate(false);
    createPage.mutate({ spaceId: currentId, templateId }, {
      onSuccess: (p) => p && navigate(`/p/${p.id}?edit=1`),
      onError: problemToast(t, "search.createPageFailed"),
    });
  };

  // DnD within the active space: reparent (drop onto a page) or reorder (drop at root).
  const onMove = ({ dragIds, parentId, index }: { dragIds: string[]; parentId: string | null; index: number }) => {
    const dragId = dragIds[0];
    if (!dragId?.startsWith("page:") || !currentId) return;
    const moved = pageById.get(dragId.slice(5));
    if (!moved) return;
    const parentPageId = parentId == null ? null : parentId.startsWith("page:") ? parentId.slice(5) : undefined;
    if (parentPageId === undefined) return;
    const afterId = afterIdForMove({ branch: lazyTree.byParent.get(parentPageId), parentPageId, movedId: moved.id, index });
    movePage.mutate({ pageId: moved.id, fromSpaceId: moved.spaceId, toSpaceId: currentId, parentId: parentPageId, afterId }, {
      // A refused drop snaps back, with the same sentences as the "Move to" dialog saying why.
      onError: (e) => notify.error(t(moveErrorKey(e))),
    });
  };

  // "/" reopens the last page, so forget the removed one first.
  const leaveRemovedPage = (id: string) => {
    forgetLastPage(tenantId, sub, id);
    navigate("/", { replace: true });
  };

  // Trash without a confirm and offer Undo, since the trash keeps the page for 30 days. Permanent
  // delete appears only in spaces without a trash, behind a typed confirm.
  const trashPage = (d: PageTreeNode) => {
    const spaceId = d.spaceId || currentId;
    if (!spaceId) return;
    // If the trashed page is open, navigate away so its body does not linger.
    const wasOpen = d.pageId === pageId;
    deletePage.mutate({ pageId: d.pageId, spaceId }, {
      onSuccess: () => {
        if (wasOpen) leaveRemovedPage(d.pageId);
        notify.success(t("toast.pageTrashed"), {
          duration: 8000,
          action: {
            label: t("sidebar.undo"),
            onClick: () => restorePage.mutate({ pageId: d.pageId, spaceId }, {
              onSuccess: () => { if (wasOpen) navigate(`/p/${d.pageId}`); },
              onError: problemToast(t, "sidebar.undoFailed"),
            }),
          },
        });
      },
      onError: problemToast(t),
    });
  };

  // The page URL on the tenant's canonical origin.
  const copyPageLink = (id: string) => {
    const url = `${canonicalOrigin ?? window.location.origin}/p/${id}`;
    // The member URL grants nothing, and the label and toast say it is for members only.
    void copyText(url, { success: t("toast.memberLinkCopied") });
  };

  // Page-row actions in one "…" menu, shown only when the space is editable.
  const onRowAction = (value: string, d: PageTreeNode) => {
    if (value === "subpage") newPage(d.pageId);
    else if (value === "share") setSharing(d.pageId);
    else if (value === "rename") setRenaming({ pageId: d.pageId, spaceId: d.spaceId, title: d.name });
    // Duplicate from the tree row, as routes.tsx onDuplicate does. The server checks view and edit.
    // The guard backs up the disabled menu entry against a second click before the first finishes.
    else if (value === "duplicate") {
      if (createPage.isPending) return;
      createPage.mutate(
        { spaceId: d.spaceId, title: `${d.name || "Untitled"} (copy)`, fromPageId: d.pageId },
        { onSuccess: (p) => p && navigate(`/p/${p.id}?edit=1`), onError: problemToast(t, "page.duplicateFailed") },
      );
    }
    else if (value === "delete") trashPage(d);
    else if (value === "copyLink") copyPageLink(d.pageId);
    else if (value === "move") setMoving({ pageId: d.pageId, spaceId: d.spaceId, title: d.name, parentId: pageById.get(d.pageId)?.parentId ?? null });
    // Irreversible, so typed confirmation (the page title) gates the button.
    else if (value === "deleteForever") setDeletingForever({ id: d.pageId, name: d.name });
  };

  // DnD guard: no dropping a page onto itself or a descendant. Only loaded pages can be walked, so
  // this is a convenience check. The server rejects cycles regardless.
  const disableDrop = ({ parentNode, dragNodes }: { parentNode: NodeApi<PageTreeNode> | null; dragNodes: NodeApi<PageTreeNode>[] }) => {
    const drag = dragNodes[0]?.data;
    if (!drag) return true;
    // Synthetic rows (placeholder, loading, more) have an empty pageId and are neither drag sources
    // nor drop targets, since dropping onto a placeholder would name an invisible parent.
    if (!drag.pageId) return true;
    if (parentNode && !parentNode.data.pageId && parentNode.data.id !== "__REACT_ARBORIST_INTERNAL_ROOT__") return true;
    if (parentNode && parentNode.data.pageId) {
      let cur: Page | undefined = pageById.get(parentNode.data.pageId);
      while (cur) {
        if (cur.id === drag.pageId) return true;
        cur = cur.parentId ? pageById.get(cur.parentId) : undefined;
      }
    }
    return false;
  };

  // `aria-disabled` instead of `disabled`, because disabled controls never fire pointerover and the delegated
  // tooltip listener could not show the tip on the end buttons. Callers must no-op onClick themselves.
  const headerBtn = "touch-hit flex cursor-pointer rounded-sm p-1 text-fg-dim transition-colors duration-[120ms] hover:bg-panel-2 hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-40";

  // Drag the right edge to resize. The width is the --sidebar-w grid column (AppShell), clamped to
  // 180–480px and persisted to localStorage.
  useEffect(() => {
    const saved = localStorage.getItem("wks.sidebarW");
    if (saved) document.documentElement.style.setProperty("--sidebar-w", saved);
  }, []);
  const onResizeStart = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const rootStyle = getComputedStyle(document.documentElement);
    // The live width, else the --rail-w default from tokens.css.
    const startW = parseInt(rootStyle.getPropertyValue("--sidebar-w"), 10) || parseInt(rootStyle.getPropertyValue("--rail-w"), 10) || 260;
    const onMove = (ev: PointerEvent) => {
      const w = Math.max(180, Math.min(480, startW + (ev.clientX - startX)));
      document.documentElement.style.setProperty("--sidebar-w", `${w}px`);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      localStorage.setItem("wks.sidebarW", getComputedStyle(document.documentElement).getPropertyValue("--sidebar-w").trim());
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }, []);

  return (
    <div className="relative flex h-full min-w-0 flex-col overflow-hidden text-[length:var(--text-ui)]" data-testid="sidebar">
      {/* The workspace name. It opens the switcher only when the account has several workspaces. */}
      <div className="box-border flex flex-none items-center border-b border-border px-2 py-1.5">
        <WorkspaceSwitcher />
      </div>
      {/* The space switcher. A space is a separate layer above the tree. */}
      <div className="box-border flex h-[var(--header-base-h)] flex-none items-center justify-between border-b border-border px-2">
        <SpaceSwitcher
          spaces={spaces}
          hasMoreSpaces={spacesQ.data?.hasMore ?? false}
          currentId={currentId}
          currentSpace={currentSpace}
          pending={current.kind === "pending"}
          onSelect={(id) => { setActiveSpaceId(id); navigate(`/spaces/${id}`); }} // switching lands on the space home
          onOpenSettings={settingsTab ? openSettings : undefined}
          settingsLabel={settingsTip}
          onNewSpace={() => setCreatingSpace(true)}
          // Shown optimistically while loading, but hidden once the capability read has failed.
          canCreateSpace={myCaps.isError ? false : (myCaps.data?.canCreateSpaces ?? true)}
          // Export lives in space settings (General) for a manager, and everyone else keeps it here.
          onExportSpace={canManage ? undefined : exportSpace}
          exportingSpace={exportingSpace}
          onOpenTopics={currentId ? () => navigate(`/spaces/${currentId}/topics`) : undefined}
          pinnedSpaceIds={spacePins.map((p) => p.resourceId)}
          onTogglePin={(spaceId) => togglePin("space", spaceId)}
          onMovePin={(spaceId, dir) => { const pin = spacePins.find((p) => p.resourceId === spaceId); if (pin) movePin("space", pin.id, dir); }}
        />
        {currentId && (canEdit || canManage || canModerate || canManageAccess) && (
          <div className="flex flex-none items-center gap-0.5">
            {/* Main half creates a blank page, and the chevron opens the template picker. */}
            {canEdit && <NewPageSplitButton onNew={() => newPage(null)} onFromTemplate={() => setPickingTemplate(true)} />}
            {/* Uses the settings layout's resolver, so every role with a settings tab gets the button. */}
            {settingsTab && <button type="button" className={headerBtn} data-tip={settingsTip} aria-label={settingsTip} data-testid="space-settings-open" onClick={openSettings}><Settings size={15} /></button>}
          </div>
        )}
      </div>

      {/* Fixed Home entry for the space root. The tree excludes the home page to avoid showing it twice. */}
      {currentId && (
        <div className="border-b border-border px-1 py-1">
          <button
            type="button"
            className={`flex h-7 w-full min-w-0 [@media(pointer:coarse)]:h-11 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-left transition-colors duration-[120ms] ${window.location.pathname === `/spaces/${currentId}` ? "bg-[color-mix(in_srgb,var(--accent)_12%,var(--panel-3))] font-medium" : "hover:bg-panel-2"}`}
            data-testid="sidebar-home"
            onClick={() => navigate(`/spaces/${currentId}`)}
          >
            <Home size={14} className="flex-none text-fg-dim" />
            <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">{currentSpace ? t("spaceHome.title", { name: currentSpace.name }) : t("sidebar.home")}</span> {/* viewer-language home label */}
          </button>
        </div>
      )}
      {/* Pinned pages from any space, above the tree. A failed read shows an inline retry, since an
          empty section would look the same as having no pins. */}
      {(pagePins.length > 0 || pinsQEarly.isError) && (
        <div className="border-b border-border px-1 py-1" data-testid="pinned-section">
          <div className="px-2 py-0.5 text-[length:var(--text-xs)] font-medium uppercase tracking-wide text-fg-dim">{t("sidebar.pinned")}</div>
          {pinsQEarly.isError && (
            <div className="px-2 py-1 text-xs text-fg-dim" data-testid="pinned-section-failed">
              {t("sidebar.loadFailed")} <button type="button" className="cursor-pointer text-[var(--accent)]" onClick={() => { void pinsQEarly.refetch(); }}>{t("sidebar.retry")}</button>
            </div>
          )}
          {/* Not a <button>: it contains action buttons, and nested buttons are invalid. role, tabIndex
              and onKeyDown make it keyboard-activatable. */}
          {!pinsQEarly.isError && pagePins.map((pin, i) => (
            <div
              key={pin.id}
              role="button"
              tabIndex={0}
              className={`group flex h-7 min-w-0 [@media(pointer:coarse)]:h-11 cursor-pointer items-center gap-1.5 rounded-lg px-2 outline-none transition-colors duration-[120ms] focus-visible:ring-2 focus-visible:ring-ring ${pin.resourceId === pageId ? "bg-[color-mix(in_srgb,var(--accent)_12%,var(--panel-3))] font-medium" : "hover:bg-panel-2"}`}
              data-testid="pinned-page"
              onClick={() => navigate(`/p/${pin.resourceId}`)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  navigate(`/p/${pin.resourceId}`);
                }
              }}
            >
              {/* The pinned page's space icon (hover shows its name). Only page pins carry `space`. */}
              {pin.space && (
                <span className="flex-none inline-flex" data-tip={pin.space.name} data-testid="pinned-page-space">
                  <SpaceIcon id={pin.space.id} name={pin.space.name} image={pin.space.iconImageUrl} size={14} />
                </span>
              )}
              <FileText size={14} className="flex-none text-fg-dim" />
              {/* Tooltip only when the name is clipped. The host checks at show time, after the hover
                  buttons have taken their width. */}
              <span
                className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap"
                data-tip-if-truncated={pin.title || t("common.untitled")}
              >{pin.title || t("common.untitled")}</span>
              <span
                className="flex flex-none gap-0.5 opacity-0 pointer-events-none [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 transition-opacity duration-[120ms] group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
                onClick={(e) => e.stopPropagation()}
              >
                <button type="button" className={headerBtn} aria-disabled={i === 0} data-tip={t("sidebar.movePinUp")} aria-label={t("sidebar.movePinUp")} data-testid="pin-up" onClick={() => i !== 0 && movePin("page", pin.id, -1)}><ChevronUp size={13} /></button>
                <button type="button" className={headerBtn} aria-disabled={i === pagePins.length - 1} data-tip={t("sidebar.movePinDown")} aria-label={t("sidebar.movePinDown")} data-testid="pin-down" onClick={() => i !== pagePins.length - 1 && movePin("page", pin.id, 1)}><ChevronDown size={13} /></button>
                <button type="button" className={headerBtn} data-tip={t("sidebar.unpin")} aria-label={t("sidebar.unpin")} data-testid="pin-remove" onClick={() => deletePin.mutate(pin.id, { onError: problemToast(t) })}><PinOff size={13} /></button>
              </span>
            </div>
          ))}
        </div>
      )}

      {spacesQ.isLoading ? (
        <SidebarTreeSkeleton />
      ) : spacesQ.isError ? (
        <div className="p-3 text-fg-dim">{t("sidebar.loadFailed")} <button type="button" className="cursor-pointer text-[var(--accent)]" onClick={() => spacesQ.refetch()}>{t("sidebar.retry")}</button></div>
      ) : spaces.length === 0 ? (
        // "Create one above" only for someone who has that button. The main pane tells the others whom to ask.
        <div className="p-3 text-fg-dim">{myCaps.data?.canCreateSpaces === true ? t("sidebar.noSpaces") : t("home.emptyTitle")}</div>
      ) : current.kind === "pending" ? (
        /* Before the error and empty branches, or "No pages yet" would flash while the space is unknown. */
        <SidebarTreeSkeleton />
      ) : pagesQ.isError || lazyTree.placeholdersError ? (
        /* Retry invalidates the whole space, since the paint alone would not reach placeholder queries. */
        <div className="p-3 text-fg-dim" data-testid="sidebar-pages-error">{t("sidebar.loadFailed")} <button type="button" className="cursor-pointer text-[var(--accent)]" onClick={() => { pagesQ.refetch(); qc.invalidateQueries({ queryKey: ["pages", currentId ?? ""] }); }}>{t("sidebar.retry")}</button></div>
      ) : pagesNotYetKnown && pages.length === 0 ? (
        /* See pagesNotYetKnown above. */
        <SidebarTreeSkeleton />
      ) : pages.length === 0 ? (
        /* Empty space. The new-page action is offered only to editors. */
        <EmptyState
          size="compact"
          icon={FileText}
          message={t("sidebar.noPages")}
          data-testid="sidebar-empty"
          action={canEdit && (
            <Button size="sm" disabled={createBusy} onClick={() => newPage(null)} data-testid="sidebar-empty-new-page">
              <FilePlus size={14} aria-hidden="true" />
              {t("sidebar.newPage")}
            </Button>
          )}
        />
      ) : (
        <PageTree
          nodes={data}
          selectedId={pageId ?? null}
          onOpen={(id) => navigate(`/p/${id}`)}
          canEdit={canEdit}
          onRowAction={onRowAction}
          onTogglePin={(d) => togglePin("page", d.pageId)}
          onMove={onMove}
          disableDrop={disableDrop}
          deleteMode={currentSpace?.deleteMode ?? "trash_only"}
          duplicatePending={duplicatePending}
          onToggleBranch={(id, open) => (open ? lazyTree.expand(id) : lazyTree.collapse(id))}
          onLoadMore={(parentId) => lazyTree.loadMore(parentId)}
          onLoadMorePlaceholders={(parentId) => lazyTree.loadMorePlaceholders(parentId)}
        />
      )}

      {/* Recent changes / Templates / Trash, pinned to the bottom of the rail. */}
      {currentId && (
        <SidebarFooter
          spaceId={currentId}
          showTrash={canEdit}
          trashTabHref={reachableSpaceTabs(currentSpace).includes("trash") ? `/spaces/${currentId}/settings/trash` : null}
        />
      )}

      <RenameDialog
        open={renaming !== null}
        initial={renaming?.title ?? ""}
        onClose={() => setRenaming(null)}
        onSubmit={(title) => { if (renaming) renamePage.mutate({ ...renaming, title }, { onError: problemToast(t, "sidebar.renameFailed") }); setRenaming(null); }}
      />
      {/* Permanent delete: typed confirmation (the page title) gates the button. The server rejects
          it outside the both/direct_only modes. */}
      <ConfirmDialog
        open={deletingForever !== null}
        title={t("sidebar.deleteForeverTitle")}
        message={t("sidebar.deleteForeverConfirm", { name: deletingForever?.name || t("common.untitled") })}
        confirmLabel={t("sidebar.deleteForever")}
        confirmTestId="tree-delete-forever-confirm"
        typedConfirmText={deletingForever?.name || t("common.untitled")}
        warning={<DeleteBacklinkWarning pageId={deletingForever?.id ?? null} onNavigate={() => setDeletingForever(null)} />}
        onClose={() => setDeletingForever(null)}
        onConfirm={() => {
          if (deletingForever) {
            const wasOpen = deletingForever.id === pageId;
            directDeletePage.mutate({ pageId: deletingForever.id, spaceId: currentId! }, {
              onSuccess: () => { notify.success(t("toast.pageDeletedForever")); if (wasOpen) leaveRemovedPage(deletingForever.id); },
              onError: problemToast(t),
            });
          }
          setDeletingForever(null);
        }}
      />
      {/* "Move to…" uses the same route as drag-and-drop. Other spaces are offered only to managers,
          since a cross-space move needs manage on the page. */}
      <MovePageDialog source={moving} onClose={() => setMoving(null)} knownPages={pages} acrossSpaces={canManage} />
      <RenameDialog
        open={creatingSpace}
        initial=""
        title={t("sidebar.newSpace")}
        label={t("sidebar.spaceName")}
        submitLabel={t("sidebar.createSpace")}
        submitting={createSpace.isPending}
        onClose={() => setCreatingSpace(false)}
        // Close on success only, so a failure keeps the typed name, and show the server's reason
        // (e.g. 403 space_creator).

        onSubmit={(name) => createSpace.mutate(name, {
          onSuccess: (s) => { if (s) setActiveSpaceId(s.id); setCreatingSpace(false); },
          onError: (e) => {
            const err = e as { status?: number; code?: string };
            notify.error(err?.status === 403 && err.code === "space_creator"
              ? t("toast.spaceCreateDenied")
              : t("toast.actionFailed"));
            void myCaps.refetch(); // the admin may have just turned it off, so re-sync the affordance
          },
        })}
      />
      <ShareDialog pageId={sharing} onClose={() => setSharing(null)} />
      <TemplatePickerDialog open={pickingTemplate} spaceId={currentId ?? null} onClose={() => setPickingTemplate(false)} onPick={newPageFromTemplate} />
      {/* Drag-to-resize handle on the sidebar's right edge. */}
      <div
        onPointerDown={onResizeStart}
        data-testid="sidebar-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label={t("sidebar.resize")}
        className="absolute inset-y-0 right-0 z-10 w-1 cursor-col-resize transition-colors duration-[120ms] hover:bg-[color-mix(in_srgb,var(--accent)_50%,transparent)]"
      />
    </div>
  );
}
