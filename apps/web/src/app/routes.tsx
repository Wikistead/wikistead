import { useCallback, useEffect, useMemo, useRef, useState, lazy, Suspense } from "react";
import { bodyEmptyMessageKey } from "./body-empty-message";
import { DocStatsLabel } from "./DocStatsLabel";
import { EMPTY_DOC_STATS, type DocStats } from "../editor/doc-stats";
import { decideMemberMove, memberMoveUndecided } from "../session/canonical-move";
import { refreshVimMono, reflectEditing } from "./FontProvider";
import { useQuery, useQueries, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Navigate, Route, Routes, useParams, useSearchParams, useNavigate, Link as RouterLink } from "react-router-dom";
// Not lazy: a hook must be called from PageRoute itself.
import { useAssistantChat } from "../assistant/useAssistantChat";
import { HomeEmpty } from "./HomeEmpty";
import { AppShell } from "./AppShell";
import { LoginScreen, RecoveryScreen } from "./LoginScreen";
import { LoginRoute } from "./LoginRoute";
import { SetupGate, SetupScreen } from "./SetupScreen";
import { SetPasswordForm } from "./SetPasswordForm";
import { AuthCard } from "./AuthCard";
import { InviteLanding } from "./InviteLanding";
import { Editor, type AnchorGetter } from "../editor/Editor";
import { useNotLiveToast, toastReason } from "../editor/useNotLiveToast";
import type { Liveness } from "../editor/collab";
import { saveTaskToggle, type TaskFlip } from "../editor/task-save";
import { makeGuestSession, type GuestSession } from "../session/guest-session";
import { isServerFault, isServerFaultError, HttpStatusError, loadVerdict } from "./serverFault";
import { setVimClipboardMode } from "../editor/live-preview/vim-clipboard";
import { createDirtySignal } from "../editor/dirtySignal";
import { createUnsyncedSignal, useUnsynced, useBeforeUnloadGuard } from "../editor/unsyncedSignal";
import { colorFromString } from "../ui/avatar";
import { FullPageLoader } from "../ui/FullPageLoader";
import { PageStatus, useMediaQuery, pageDeleteEntries, type PageControlsProps } from "./PageControls";
import { PageHeaderBar } from "./PageHeaderBar";
import { Breadcrumbs, BreadcrumbTrail } from "./Breadcrumbs";
import { PresenceFacepile } from "./PresenceFacepile";
import { readLastPage, recordLastPage, forgetLastPage } from "./last-page";
import type { AwarenessLike } from "../editor/macro-presence";
import { resolveKey, eventMatches } from "./keybindings";
import { migrateStoredMode, nextEditMode, readLocalMode, writeLocalMode, editorDisplayMode, type EditMode } from "./display-mode-prefs";
import { Home, Lock, Snowflake, ArrowLeft, FilePen, FileText, PenLine, List, Sparkles } from "lucide-react";
import { useHeadingHashLanding, replaceHashWith } from "../toc/useHashLanding";
import { PageTitle } from "./PageTitle";
import { PageIconControl, usePageIcon } from "./PageIcon";
import { extractFrontmatterIcon } from "../lib/page-icon";
import { PrintSurface } from "./PrintSurface";
import { downloadBrowserExport, printBrowserExport } from "../data/exportBrowser";
import { makeDiagramRenderer } from "../editor/diagram-renderer";
// Export resolves embeds the same way as the editor, so the file and the screen agree.
import { makeTranscludeResolver } from "../editor/transclude-resolver";
import { makeImageResolver } from "../editor/image-resolver";
import { makePageListSource } from "../editor/page-list-source";
import { deniedEmbedLabel } from "../editor/macros/placeholder";
import { currentMacroTheme } from "../editor/macros/theme";
// visibleHeadings has no such guard: the TOC highlight needs every (scroll-driven) update.
import { PageMeta } from "./PageMeta";
import { useScrollAwayBand, SCROLL_AWAY_BAND_QUERY } from "./scroll-away-band";
import { useTocToggle, TOC_SHEET_QUERY } from "../toc/useTocToggle";
import { canDockPanels, readPanelOpen, writePanelOpen } from "../ui/right-panel-dock";
import { BandFade } from "./BandFade";
import { ProgressRing } from "./ProgressRing";
import { useTheme } from "./ThemeProvider";
import { ThemeToggle } from "./ThemeToggle";
import { LanguageToggle } from "./LanguageToggle";
import { Input } from "../ui/Input";
import { ShareDialog } from "../ui/ShareDialog";
import { PageRestrictionsDialog } from "../ui/PageRestrictionsDialog";
import { PageFreezeDialog } from "../ui/PageFreezeDialog";
import { TocChrome } from "../toc/TocChrome";
import { useTocPref } from "../toc/useTocPref";
import type { Heading } from "../editor/headings";
import { LoadFailed } from "../ui/LoadFailed";
import { NotFoundState } from "../ui/NotFoundState";
import { EmptyState } from "../ui/EmptyState";
import { ErrorBoundary } from "./ErrorBoundary";
import { Button } from "../ui/Button";
import { ProseSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { notify } from "../ui/toast";
import { notifyProblem, problemToast } from "../data/problem-message";
import { useComments } from "../data/comments";
import { Sidebar } from "../sidebar/Sidebar";
import { PageTree, type PageTreeNode } from "../sidebar/PageTree";
import { SearchBox } from "../search/SearchBox";
import { useSession } from "../session/SessionProvider";
import { fetchGuestToken, apiFetch, assetUrl, type GuestToken } from "../data/apiClient";
import { useProductName } from "./product-name";
import { usePage, usePublished, usePublish, useRenamePage, useToggleTask, useAccountSettings, useDeletePage, useDirectDeletePage, useRestorePage, useAncestorTitles, useCreatePage, useEntitlements, useSpacesPage, useResolvedSpace, useResolvedSpaceState, useBranding, invalidateSpaces, useAiCapability, useInviteDoors, useUpdateAccountSettings, useSimilarPages, type Page } from "../data/queries";
import { SimilarPagesPanel } from "./SimilarPages";
import { PoweredByBadge, PublicCopyButton, type PublicCopyInfo } from "./public-growth";
import { CopyPublicRoute } from "./CopyPublicRoute";
import { TenantBrand } from "./BrandLockup";
import { Avatar } from "../ui/Avatar";
import { GuestSidebar, type GuestPlaceholder } from "./GuestSidebar";
import { useExtensionStateSettled } from "./ExtensionsApplier";
import { ConfirmDialog } from "../ui/dialogs";
import { DeleteBacklinkWarning } from "./DeleteBacklinkWarning";
import { SaveTemplateDialog } from "./SaveTemplateDialog";
import { guestImageUploader } from "./guest-uploader";
import { uploadAttachment } from "../attachments/useAttachments";
import { downloadPageExport } from "../data/exportApi";
import { useActiveSpace } from "./ActiveSpace";

// Route-based code splitting: subtrees off the editor path load from their own chunks.
const AdminRoot = lazy(() => import("../settings/AdminPage").then((m) => ({ default: m.AdminRoot })));
const AccountRoot = lazy(() => import("../settings/AccountPage").then((m) => ({ default: m.AccountRoot })));
const SpaceSettingsRoot = lazy(() => import("../settings/SpaceSettingsPage").then((m) => ({ default: m.SpaceSettingsRoot })));
const TemplatesRoute = lazy(() => import("./TemplatesPage").then((m) => ({ default: m.TemplatesRoute })));
const RecentChangesRoute = lazy(() => import("./RecentChangesPage").then((m) => ({ default: m.RecentChangesRoute })));
const SpaceTopicsRoute = lazy(() => import("./SpaceTopicsPage").then((m) => ({ default: m.SpaceTopicsRoute })));
const ReviewQueueRoute = lazy(() => import("../review/ReviewQueuePage").then((m) => ({ default: m.ReviewQueueRoute })));
const WatchListRoute = lazy(() => import("../notifications/WatchListPage").then((m) => ({ default: m.WatchListRoute })));
const MemberCardRoute = lazy(() => import("./MemberCardPage").then((m) => ({ default: m.MemberCardRoute })));
// Right panels mount on demand, so each is its own chunk.
const CommentsPanel = lazy(() => import("../comments/CommentsPanel").then((m) => ({ default: m.CommentsPanel })));
const AnalyticsRightPanel = lazy(() => import("./AnalyticsRightPanel").then((m) => ({ default: m.AnalyticsRightPanel })));
const HistoryPanel = lazy(() => import("../history/HistoryPanel").then((m) => ({ default: m.HistoryPanel })));
const DiffModal = lazy(() => import("../history/DiffModal").then((m) => ({ default: m.DiffModal })));
const AttachmentsPanel = lazy(() => import("../attachments/AttachmentsPanel").then((m) => ({ default: m.AttachmentsPanel })));
const RelatedPanel = lazy(() => import("./RelatedPanel").then((m) => ({ default: m.RelatedPanel })));
const AssistantPanel = lazy(() => import("../assistant/AssistantPanel").then((m) => ({ default: m.AssistantPanel })));
// Chrome-free fallback shown on the first navigation to a lazy subtree.
function LazyFallback() {
  const { t } = useTranslation();
  return <FullPageLoader />;
}

const KEYMAP_LS = "wks.editorVim";
const readLocalVim = () => { try { return localStorage.getItem(KEYMAP_LS) === "1"; } catch { return false; } };
const writeLocalVim = (on: boolean) => { try { localStorage.setItem(KEYMAP_LS, on ? "1" : "0"); } catch { /* no storage */ } };

// Vim typography needs the keymap (here) and the user's toggle (FontProvider), so they meet on <html>.
function reflectVim(on: boolean): void {
  const root = document.documentElement;
  if (on) root.setAttribute("data-vim-on", "");
  else root.removeAttribute("data-vim-on");
  refreshVimMono();
}

// Guest editor keymap: localStorage only, as there is no server profile.
function useVimPref(): [boolean, () => void] {
  const [vim, setVim] = useState(readLocalVim);
  const toggle = useCallback(() => setVim((v) => { writeLocalVim(!v); return !v; }), []);
  useEffect(() => { reflectVim(vim); return () => reflectVim(false); }, [vim]);
  return [vim, toggle];
}

// Member editor keymap. The account startup mode is 'vim' (on), 'default' (off) or 'local' (this
// device's last toolbar toggle). The toolbar toggle always writes localStorage only.
function useEditorKeymap(): [boolean, () => void] {
  const settings = useAccountSettings();
  const [vim, setVim] = useState(readLocalVim);
  const mode = settings.data?.editorKeymap; // 'vim' | 'default' | 'local' | undefined (loading)
  // Clipboard mode is a module ref read per keystroke, so toggling needs no Compartment reconfigure
  // and collab stays intact. Guests keep the 'off' default.
  const clipMode = settings.data?.editorVimClipboard;
  useEffect(() => { setVimClipboardMode(clipMode ?? "off"); }, [clipMode]);
  useEffect(() => {
    if (!mode) return;
    if (mode === "vim") setVim(true);
    else if (mode === "default") setVim(false);
    else setVim(readLocalVim()); // 'local'
  }, [mode]);
  useEffect(() => { reflectVim(vim); return () => reflectVim(false); }, [vim]);
  const toggle = useCallback(() => setVim((v) => { writeLocalVim(!v); return !v; }), []);
  return [vim, toggle];
}

// editor.toggleVim (default Ctrl+Alt+V, rebindable for AltGr layouts). Window-level so focus does
// not matter. It is matched by event.code so it works across keyboard layouts.
function useVimToggleShortcut(toggle: () => void, enabled: boolean, chord: string) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (eventMatches(e, chord)) {
        e.preventDefault();
        toggle();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle, enabled, chord]);
}

// Editor display mode (Live / Source), independent of vim. Guests use localStorage only.
function useDisplayMode(): [EditMode, () => void, (m: EditMode) => void] {
  const [mode, setMode] = useState<EditMode>(() => readLocalMode().mode);
  const set = useCallback((next: EditMode) => { writeLocalMode(next); setMode(next); }, []);
  const cycle = useCallback(() => setMode((m) => { const next = nextEditMode(m); writeLocalMode(next); return next; }), []);
  return [mode, cycle, set];
}
// Member display mode: the account startup mode is 'live', 'source' or 'local' (this device's last
// toggle). Retired local values migrate on read ("wysiwyg" → Live plus the hide-marks setting).
function useMemberDisplayMode(): { mode: EditMode; cycle: () => void; set: (m: EditMode) => void; hideMarks: boolean } {
  const settings = useAccountSettings();
  const update = useUpdateAccountSettings();
  const [mode, setMode] = useState<EditMode>(() => readLocalMode().mode);
  const pref = settings.data?.editorDisplayMode; // 'live' | 'source' | 'local' | undefined (loading)
  const hideMarks = settings.data?.editorHideMarks ?? false;
  const updateMutate = update.mutate;
  useEffect(() => {
    if (!pref) return;
    if (pref === "local") {
      const local = readLocalMode();
      setMode(local.mode);
      // One-time copy to the account. On failure it is retried on the next load.
      if (local.migratedHideMarks && !hideMarks) updateMutate({ editorHideMarks: true }, { onError: () => {} });
    } else {
      // Normalise defensively: an older server could still answer a retired value.
      setMode(migrateStoredMode(pref).mode);
    }
  }, [pref]);
  const set = useCallback((next: EditMode) => { writeLocalMode(next); setMode(next); }, []);
  const cycle = useCallback(() => setMode((m) => { const next = nextEditMode(m); writeLocalMode(next); return next; }), []);
  return { mode, cycle, set, hideMarks };
}
// Whether the header shows the vim button (vim stays reachable via the shortcut and settings).
function useShowVimToggle(): boolean {
  const settings = useAccountSettings();
  return settings.data?.editorChrome?.vimToggleVisible ?? true;
}
// editor.cycleDisplayMode, like the vim toggle. Default Ctrl+Alt+E: plain Ctrl+E is vim's scroll-down.
function useDisplayModeShortcut(cycle: () => void, enabled: boolean, chord: string) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => { if (eventMatches(e, chord)) { e.preventDefault(); cycle(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cycle, enabled, chord]);
}

// Keep the previous array when headings did not change, so typing does not re-render the route.
const sameHeadings = (a: Heading[], b: Heading[]) =>
  a.length === b.length && a.every((h, i) => h.from === b[i]!.from && h.text === b[i]!.text && h.level === b[i]!.level);

// WebSocket needs an absolute URL, so a relative "/collab" is resolved against the current origin.
function resolveCollabUrl(): string {
  const v = (import.meta as any).env?.VITE_COLLAB_URL ?? "/collab";
  if (/^wss?:\/\//.test(v)) return v;
  const scheme = window.location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${window.location.host}${v.startsWith("/") ? v : `/${v}`}`;
}
const COLLAB_URL = resolveCollabUrl();

// Skeleton or empty state, as an opaque overlay: the Editor stays mounted so collab/presence survive.
function BodyPlaceholder({ loading, empty, canEdit, onEdit, neverPublished }: { loading: boolean; empty: boolean; canEdit: boolean; onEdit?: () => void; neverPublished?: boolean }) {
  const { t } = useTranslation();
  const showSkeleton = useDelayedFlag(loading);
  if (!showSkeleton && !empty) return null;
  return (
    <div
      className="pointer-events-none absolute inset-0 z-[1] flex justify-center bg-[var(--bg)]"
      // Matches the surface's top padding so the first bar sits on the first line of prose.
      style={{ paddingTop: "var(--wks-band-h, 0px)" }}
      data-testid="body-placeholder"
      data-state={showSkeleton ? "loading" : "empty"}
    >
      {/* Same measure and padding as .cm-content, so nothing shifts on replacement. */}
      <div className="w-full max-w-[740px] px-[var(--space-5)]">
        {showSkeleton ? (
          <ProseSkeleton />
        ) : (
          <EmptyState
            icon={canEdit ? FilePen : FileText}
            message={t(bodyEmptyMessageKey({ canEdit, neverPublished }))}
            messageTestId="page-empty"
            className="min-h-[12rem]"
            action={canEdit && onEdit && (
              <Button size="sm" className="pointer-events-auto" onClick={onEdit} data-testid="page-empty-start">
                <PenLine size={14} aria-hidden="true" />
                {t(neverPublished ? "page.edit" : "page.startWriting")}
              </Button>
            )}
          />
        )}
      </div>
    </div>
  );
}

// Skeleton for the guest and public shells while they resolve, in the same reading column.
function ShellLoading() {
  const show = useDelayedFlag(true);
  return (
    <div className="flex justify-center" data-testid="shell-loading">
      <div className="w-full max-w-[740px] px-[var(--space-5)] pt-10">{show ? <ProseSkeleton /> : null}</div>
    </div>
  );
}

// Pure so it can be tested without a DOM. The caller stores `appliedFor` in its ref when `apply`.
export function openSpaceForPageDecision(
  lastAppliedFor: string | undefined,
  pageId: string | undefined,
  openSpaceId: string | undefined,
): { apply: false } | { apply: true; appliedFor: string | undefined; spaceId: string } {
  if (!openSpaceId || lastAppliedFor === pageId) return { apply: false };
  return { apply: true, appliedFor: pageId, spaceId: openSpaceId };
}

function PageRoute({ pageIdOverride, homeSpaceName }: { pageIdOverride?: string; homeSpaceName?: string } = {}) {
  const { t } = useTranslation();
  const params = useParams<{ pageId: string }>();
  const pageId = pageIdOverride ?? params.pageId;
  // `pageIdOverride` is set by the space-root route to render the home page.
  const [searchParams, setSearchParams] = useSearchParams();
  const autoEdit = searchParams.get("edit") === "1";
  // The diff modal is URL-driven (?diff=<revId>) so it survives reload, and the editor stays mounted.
  const diffRevId = searchParams.get("diff");
  const openDiff = useCallback((revId: string) => setSearchParams((p) => { p.set("diff", revId); return p; }), [setSearchParams]);
  const closeDiff = useCallback(() => setSearchParams((p) => { p.delete("diff"); return p; }), [setSearchParams]);
  const { status, getCollabToken, tenantId, sub, user, logout, token, retryAuth } = useSession();
  // UI gating only, since the collab server enforces. Defaults to view, so a 404 page is never editable.
  const pageQ = usePage(pageId ?? "");
  const page = pageQ.data;
  const capability = page?.capability ?? "view";
  // Cheap and not rate-limited, so fetched once per page load.
  const aiCapability = useAiCapability();
  const pageSpace = useResolvedSpace(!pageIdOverride ? page?.spaceId : null);
  const homeOwner = !pageIdOverride && pageId && pageSpace && pageSpace.homePageId === pageId ? pageSpace : undefined;

  // View renders the published snapshot. Editors also get Publish and an unpublished indicator.
  const publishedQ = usePublished(pageId ?? "");
  const published = publishedQ.data;
  const publish = usePublish(pageId ?? "");
  const renamePage = useRenamePage();

  // Opening a page makes its space active. Keyed on the page id: keyed on the space id, a background
  // refetch would undo a space switch the user just made in the sidebar.
  const { setActiveSpaceId } = useActiveSpace();
  const openSpaceId = page?.spaceId;
  const spaceAppliedForPageRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const decision = openSpaceForPageDecision(spaceAppliedForPageRef.current, pageId, openSpaceId);
    if (decision.apply) {
      spaceAppliedForPageRef.current = decision.appliedFor;
      setActiveSpaceId(decision.spaceId);
    }
  }, [pageId, openSpaceId, setActiveSpaceId]);

  // The sidebar's unpublished dot reads the ["pages"] list, which does not poll. Invalidate it once
  // when usePublished's server poll turns dirty.
  const dirty = published?.hasUnpublishedChanges ?? false;
  const openSpaceForDirty = page?.spaceId;
  const prevDirtyRef = useRef(false);
  const qcForDirty = useQueryClient();
  useEffect(() => {
    if (dirty && !prevDirtyRef.current && openSpaceForDirty) qcForDirty.invalidateQueries({ queryKey: ["pages", openSpaceForDirty] });
    prevDirtyRef.current = dirty;
  }, [dirty, openSpaceForDirty, qcForDirty]);

  const spaceId = page?.spaceId;
  const qc = useQueryClient();
  const onUploadImage = useCallback(
    async (file: File, onProgress?: (loaded: number, total: number) => void) => {
      if (!spaceId || !pageId) return null;
      const { id, filename } = await uploadAttachment(spaceId, pageId, token, file, onProgress);
      // The bare upload helper skips the mutation, so refresh the Attachments panel explicitly.
      qc.invalidateQueries({ queryKey: ["attachments", pageId] });
      return { ref: `wks-attachment:${id}`, alt: filename };
    },
    [spaceId, pageId, token, qc],
  );

  // The comments panel builds inline threads from the editor's selection via this getter.
  const anchorGetterRef = useRef<AnchorGetter | null>(null);
  const linkAppenderRef = useRef<((pageId: string, title: string) => boolean) | null>(null); // "Link" on a similar page
  // Table of contents. Callbacks are stable so <Editor>'s memo holds.
  const { on: tocOn, setOn: setTocOn, depth: tocDepth } = useTocPref();
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [activeHeading, setActiveHeading] = useState<number | null>(null);
  const [visibleHeadings, setVisibleHeadings] = useState<number[]>([]);
  const tocJumpRef = useRef<((from: number) => void) | null>(null);
  const onHeadings = useCallback((h: Heading[]) => setHeadings((prev) => (sameHeadings(prev, h) ? prev : h)), []);
  const onActiveHeading = useCallback((f: number | null) => setActiveHeading(f), []);
  const onVisibleHeadings = useCallback((f: number[]) => setVisibleHeadings(f), []);
  // /p/:id#<slug> deep link: jump once the heading exists, like a TOC click.
  const tocJump = useCallback((f: number) => tocJumpRef.current?.(f), []);
  useHeadingHashLanding(headings, tocJump);
  // Live task-checkbox progress for the title-band ring, deduplicated like onHeadings.
  const [taskProgress, setTaskProgress] = useState<{ done: number; total: number }>({ done: 0, total: 0 });
  const onTaskProgress = useCallback((p: { done: number; total: number }) => setTaskProgress((prev) => (prev.done === p.done && prev.total === p.total ? prev : p)), []);
  const [docStats, setDocStats] = useState<DocStats>(EMPTY_DOC_STATS);
  // Scroll fan-out for the narrow TOC overlay. A ref'd Set, so scrolling never re-renders the route.
  const tocScrollListeners = useRef(new Set<() => void>());
  const onScrollActivity = useCallback(() => { tocScrollListeners.current.forEach((fn) => fn()); }, []);
  const subscribeTocScroll = useCallback((fn: () => void) => { tocScrollListeners.current.add(fn); return () => { tocScrollListeners.current.delete(fn); }; }, []);
  // External dirty store, written by the editor and read by the toolbar. It never re-renders this route.
  const dirtySig = useRef(createDirtySignal()).current;
  // An edit has not reached the collab server yet. False for a saved draft, unlike `dirtySig`.
  const unsyncedSig = useRef(createUnsyncedSignal()).current;
  const unsynced = useUnsynced(unsyncedSig);
  const onUnsyncedChanges = useCallback((v: boolean) => unsyncedSig.set(v), [unsyncedSig]);
  // Closing the tab would discard unsent edits, so warn before unload.
  useBeforeUnloadGuard(unsynced);
  const { data: threads } = useComments(pageId ?? "");
  // Flatten the infinite query. openComments counts loaded threads only.
  const threadList = useMemo(() => (threads?.pages ?? []).flatMap((p) => p?.threads ?? []), [threads]);
  // Memoized so <Editor> only sees a new array when the threads change.
  const inlineComments = useMemo(() => threadList
    .filter((t) => t.kind === "inline" && t.anchorStart && t.anchorEnd)
    .map((t) => ({ threadId: t.id, anchorStart: t.anchorStart!, anchorEnd: t.anchorEnd!, resolved: t.status === "resolved" })), [threadList]);
  const openComments = threadList.filter((t) => t.status === "open").length;

  // The open state persists only where the panel docks (lg+).
  const [commentsOpen, setCommentsOpen] = useState(() => readPanelOpen("wks.commentsOpen"));
  const toggleComments = () => {
    const willOpen = !commentsOpen;
    setCommentsOpen(willOpen);
    writePanelOpen("wks.commentsOpen", willOpen);
    if (willOpen) closeOtherRightPanels("comments");
  };
  const closeComments = useCallback(() => {
    setCommentsOpen(false);
    writePanelOpen("wks.commentsOpen", false);
  }, []);

  // History panel, persisted the same way. Restore is offered to editors only, and the server re-checks.
  const [historyOpen, setHistoryOpen] = useState(() => readPanelOpen("wks.historyOpen")); // lg+ only
  const toggleHistory = () => {
    const willOpen = !historyOpen;
    setHistoryOpen(willOpen);
    writePanelOpen("wks.historyOpen", willOpen);
    if (willOpen) closeOtherRightPanels("history");
  };
  const closeHistory = useCallback(() => {
    setHistoryOpen(false);
    writePanelOpen("wks.historyOpen", false);
  }, []);

  // Right panels below are opened from the ⋯ menu and not persisted.
  const [attachmentsOpen, setAttachmentsOpen] = useState(false);
  const toggleAttachments = () => {
    const willOpen = !attachmentsOpen;
    setAttachmentsOpen(willOpen);
    if (willOpen) closeOtherRightPanels("attachments");
  };
  const closeAttachments = useCallback(() => setAttachmentsOpen(false), []);

  const [relatedOpen, setRelatedOpen] = useState(false);
  const toggleRelated = () => {
    const willOpen = !relatedOpen;
    setRelatedOpen(willOpen);
    if (willOpen) closeOtherRightPanels("related");
  };
  const closeRelated = useCallback(() => setRelatedOpen(false), []);

  // The analytics endpoint gates on manager role and entitlement.
  const [analyticsOpen, setAnalyticsOpen] = useState(false);
  const toggleAnalytics = () => {
    const willOpen = !analyticsOpen;
    setAnalyticsOpen(willOpen);
    if (willOpen) closeOtherRightPanels("analytics");
  };
  const closeAnalytics = useCallback(() => setAnalyticsOpen(false), []);

  // The chat hook lives here so the conversation survives closing the panel and changing pages.
  const assistantAmbient = useMemo(() => ({
    ...(pageId && page ? { openPage: { id: pageId, title: page.title } } : {}),
    ...(spaceId ? { spaceId } : {}),
  }), [pageId, page, spaceId]);
  const assistantChat = useAssistantChat(token, assistantAmbient);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const toggleAssistant = () => {
    const willOpen = !assistantOpen;
    setAssistantOpen(willOpen);
    if (willOpen) closeOtherRightPanels("assistant");
  };
  const closeAssistant = useCallback(() => setAssistantOpen(false), []);

  const closeOtherRightPanels = (keep: "comments" | "history" | "attachments" | "related" | "analytics" | "assistant") => {
    if (keep !== "comments") { setCommentsOpen(false); writePanelOpen("wks.commentsOpen", false); }
    if (keep !== "history") { setHistoryOpen(false); writePanelOpen("wks.historyOpen", false); }
    if (keep !== "attachments") setAttachmentsOpen(false);
    if (keep !== "related") setRelatedOpen(false);
    if (keep !== "analytics") setAnalyticsOpen(false);
    if (keep !== "assistant") setAssistantOpen(false);
  };
  // Below lg, close undocked panels on navigation so they do not cover the next page.
  const panelPageRef = useRef(pageId);
  useEffect(() => {
    if (panelPageRef.current === pageId) return;
    panelPageRef.current = pageId;
    if (canDockPanels()) return;
    setCommentsOpen(false); setHistoryOpen(false); setAttachmentsOpen(false);
    setRelatedOpen(false); setAnalyticsOpen(false); setAssistantOpen(false);
  }, [pageId]);

  const [sharing, setSharing] = useState(false);
  const [restricting, setRestricting] = useState(false);
  const [freezing, setFreezing] = useState(false);
  const [deletingForever, setDeletingForever] = useState(false);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const deletePage = useDeletePage();
  const restorePage = useRestorePage();
  const directDeletePage = useDirectDeletePage();
  // The space's delete policy picks the ⋯ menu's delete entries (UI only, since the server enforces).
  const activeSpace = useResolvedSpace(spaceId);
  const deleteMode = activeSpace?.deleteMode ?? "trash_only";
  const duplicatePage = useCreatePage();
  // Export and print are plain fetches, so each has its own in-flight flag.
  const [exportingMd, setExportingMd] = useState(false);
  const [exportingHtml, setExportingHtml] = useState(false);
  const [printing, setPrinting] = useState(false);
  const navigate = useNavigate();

  // Editing starts on for the create-page flow (?edit=1).
  const canEdit = capability === "edit";
  const [editing, setEditing] = useState(autoEdit);
  // PageRoute is not remounted on a param change, so reset editing and both signals per page.
  // Otherwise the previous page's state would linger (a view-only page never reports).
  useEffect(() => { setEditing(autoEdit); dirtySig.set(false); unsyncedSig.set(false); }, [pageId, autoEdit, dirtySig, unsyncedSig]);
  // Record one view per page open in view mode, so analytics counts readers. The server dedups.
  const viewSignaledRef = useRef<string | null>(null);
  useEffect(() => {
    if (!pageId || editing || viewSignaledRef.current === pageId) return;
    viewSignaledRef.current = pageId;
    apiFetch(`/pages/${encodeURIComponent(pageId)}/view`, token, { method: "POST" }).catch(() => {});
  }, [pageId, editing, token]);
  const [vim, toggleVim] = useEditorKeymap();
  const keybindings = useAccountSettings().data?.keybindings; // overrides ({} by default)
  // Cleared on unmount so leaving mid-edit does not leave the marker behind.
  useEffect(() => { reflectEditing(editing); return () => reflectEditing(false); }, [editing]);
  useVimToggleShortcut(toggleVim, editing, resolveKey("editor.toggleVim", keybindings));
  const showVimToggle = useShowVimToggle();
  const { mode: displayMode, cycle: cycleDisplayMode, set: setDisplayMode, hideMarks } = useMemberDisplayMode();
  useDisplayModeShortcut(cycleDisplayMode, editing, resolveKey("editor.cycleDisplayMode", keybindings));
  const isDesktop = useMediaQuery("(min-width: 768px)"); // phones fold the breadcrumb trail
  const isWide = useMediaQuery("(min-width: 1200px)"); // enough right whitespace for the TOC rail
  const tocToggle = useTocToggle(tocOn, setTocOn, !isDesktop); // a sheet on demand on a phone
  // Vim breaks soft-keyboard input, so a coarse pointer forces it off without touching the stored
  // preference. Hide-marks yields to vim instead (editorDisplayMode).
  const coarsePointer = useMediaQuery("(pointer: coarse)");
  const vimForcedOff = coarsePointer;
  const effectiveVim = vim && !vimForcedOff;
  const editorMode = editorDisplayMode(displayMode, hideMarks, effectiveVim);
  // Draft / Unpublished-changes chip (read mode), only meaningful for editors.
  const publishState = !canEdit ? null : published?.publishedMd == null ? "draft" : published?.hasUnpublishedChanges ? "unpublished" : null;

  // Depend on `publish.mutate`. react-query returns a fresh mutation object every render, which would
  // defeat <Editor>'s memo, while `mutate` is stable.
  const publishMutate = publish.mutate;
  // Connection state for the band. Events are rare and the callback is stable.
  const [liveness, setLiveness] = useState<Liveness>({ live: false, reason: "connecting" });
  const onLiveness = useCallback((s: Liveness) => setLiveness(s), []);
  const [awareness, setAwareness] = useState<AwarenessLike | null>(null);
  const onAwareness = useCallback((a: AwarenessLike | null) => setAwareness(a), []);
  // "/" reopens the last visited page. Recorded only after the page loads, so a denied id is never kept.
  const resolvedPageId = page?.id;
  useEffect(() => {
    if (resolvedPageId) recordLastPage(tenantId, sub, resolvedPageId);
  }, [resolvedPageId, tenantId, sub]);
  // Breadcrumb ancestors. A trashed page also sends the user up one level using these.
  const ancestorsQ = useAncestorTitles(spaceId && pageId && !pageIdOverride ? [{ spaceId, pageId }] : [], !!(spaceId && pageId && !pageIdOverride));
  // Read by the stable `publishPage`, which would otherwise close over a stale value.
  const livenessRef = useRef(liveness);
  livenessRef.current = liveness;
  // Dismissible connection toast. `toastReason` decides when it shows.
  useNotLiveToast(`notlive:member:${pageId}`, toastReason({ canEdit, reason: liveness.reason, unsynced }), liveness.live);

  // `:w` publishes and stays in edit. `:wq` and the Publish button return to the rendered view.
  const publishPage = useCallback((opts?: { stay?: boolean }) => {
    if (!canEdit) return;
    // Offline, publish would snapshot a draft missing recent edits.
    if (!livenessRef.current.live) { notify.error(t("toast.publishBlockedNotLive")); return; }
    publishMutate(undefined, {
      onSuccess: (r) => {
        dirtySig.set(false); if (!opts?.stay) setEditing(false); notify.success(t("toast.published"));
        // Report mentions skipped by a limit.
        const dropped = r?.mentionsNotNotified ?? 0;
        if (dropped > 0) notify.info(t("bodyMention.notNotifiedAfterPublish", { count: dropped }));
      },
      onError: problemToast(t, "toast.publishFailed"),
    });
  }, [canEdit, publishMutate, dirtySig, t]);
  const publishPageStay = useCallback(() => publishPage({ stay: true }), [publishPage]); // vim :w
  const exitEdit = useCallback(() => setEditing(false), []); // vim :q

  // View-mode checkbox toggle for editors (the server enforces). Rejects so the editor can revert its
  // optimistic flip.
  const toggleTask = useToggleTask(pageId ?? "");
  const toggleTaskAsync = toggleTask.mutateAsync; // stable across renders (see publishPage above)
  const onToggleTask = useCallback(
    (index: number, flip: TaskFlip, checked: boolean) =>
      toggleTaskAsync({ index, flip, checked }).then(() => undefined).catch((e) => {
        // Read `.status` structurally: Vite dev can duplicate the apiClient module, breaking instanceof.
        // `task_burst` is transient and swallowed without a revert. The follow-up refetch reconciles.
        const err = e as { status?: number; code?: string } | null;
        if (err?.status === 409 && err.code === "task_burst") return undefined;
        // `task_not_stored`: the flip never reached the draft, so "publish first" would be wrong.
        const notStored = err?.status === 409 && err.code === "task_not_stored";
        const dirty = err?.status === 409 && !notStored;
        notify.error(t(notStored ? "toast.taskToggleNotStored" : dirty ? "toast.taskToggleDirty" : "toast.actionFailed"));
        throw e; // let the editor revert the optimistic flip
      }),
    [toggleTaskAsync, t],
  );
  // The header band overlaps the editor, which pads its top by --wks-band-h, kept current here. Below
  // md the band scrolls away instead. Declared before the early returns (rules of hooks).
  const scrollAwayBandRef = useScrollAwayBand(!isDesktop);
  const bandRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const parent = el.parentElement;
    if (!parent) return;
    scrollAwayBandRef(el);
    const set = () => parent.style.setProperty("--wks-band-h", `${Math.ceil(el.getBoundingClientRect().height)}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => { ro.disconnect(); parent.style.removeProperty("--wks-band-h"); scrollAwayBandRef(null); };
  }, [scrollAwayBandRef]);

  // Hooks must stay above the early returns. Export and print use the published body, else the live doc.
  const docTextRef = useRef<(() => string) | null>(null);
  // Frontmatter icon: live from the draft for editors, else from the published body.
  const pageIcon = usePageIcon({ publishedMd: published?.publishedMd, projected: page?.icon, canEdit: canEdit && !pageIdOverride });
  // plantuml renders server-side, so export asks the host, like the editor does.
  const exportHosts = useMemo(() => (pageId ? { diagram: {
    handles: (lang: string) => lang === "plantuml",
    // Paper is always light, so request the light plantuml theme.
    render: (lang: string, source: string) => makeDiagramRenderer(token, pageId)(lang, source, "light"),
  }, transclude: {
    // `:::embed-page` preserves on export, so it needs the same resolver as the editor.
    resolve: makeTranscludeResolver(token, pageId),
    deniedLabel: deniedEmbedLabel(),
  },
  // Same member resolvers as the editor. The server re-checks view on every image and list.
  image: { resolve: makeImageResolver(token) },
  list: makePageListSource({ pageId, token, queryClient: qc, navigate: (id: string) => navigate(`/p/${id}`) }),
  } : undefined), [pageId, token, qc, navigate]);
  const exportSource = useCallback((): string => {
    const pub = published?.publishedMd ?? "";
    if (pub.trim()) return pub;
    return docTextRef.current?.() ?? "";
  }, [published?.publishedMd]);

  // Ctrl+P uses the same path as the menu's Print, and the print portal is only a fallback.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "p" && e.key !== "P") return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (!pageId) return; // no page in view: let the browser do its default
      e.preventDefault();
      const md = exportSource();
      if (md.trim()) void printBrowserExport(md, page?.title ?? "Untitled", exportHosts);
      else window.print();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pageId, token, exportSource, page?.title]);

  if (status === "loading") return <AppShell><FullPageLoader /></AppShell>;
  // Unknown session state is different from "signed out", so offer a retry instead of the sign-in screen.
  if (status === "unavailable") return <AppShell><LoadFailed testId="session-unavailable" variant="page" onRetry={retryAuth} /></AppShell>;
  if (status === "anon") return <SetupGate><LoginScreen /></SetupGate>;
  // Missing and denied pages share one 404, so the resource's existence is not revealed. A 5xx,
  // timeout or offline tab is reported as unavailable instead.
  if (pageId && pageQ.isError) {
    if (loadVerdict(pageQ.isError, pageQ.error) === "unavailable") {
      return (
        <AppShell sidebar={<Sidebar />} search={<SearchBox />} onLogout={logout}>
          <LoadFailed testId="page-unavailable" variant="page" onRetry={() => { void pageQ.refetch(); }} />
        </AppShell>
      );
    }
    return (
      <AppShell sidebar={<Sidebar />} search={<SearchBox />} onLogout={logout}>
        <NotFoundState data-testid="page-not-found" message={t("page.notFound")} homeLabel={t("nav.home")} />
      </AppShell>
    );
  }
  // /p/<home-id> canonicalises to the space root.
  if (homeOwner) return <Navigate to={`/spaces/${homeOwner.id}`} replace />;

  const docName = `t:${tenantId}:p:${pageId}`;
  // Trash is reversible: no confirm, just an Undo toast. Go up one level, since "/" would reopen the page.
  const trashCurrentPage = async () => {
    if (!pageId || !spaceId || deletePage.isPending) return;
    const trashedId = pageId;
    const parent = ancestorsQ.data?.[trashedId]?.at(-1);
    // Fetch backlinks for the toast before the move (a trashed page has none), with a short timeout.
    const links = await Promise.race([
      qc.fetchQuery({ queryKey: ["backlinks", trashedId], queryFn: () => apiFetch<{ id: string }[]>(`/pages/${encodeURIComponent(trashedId)}/backlinks`, token).then((r) => r ?? []), staleTime: 30_000 }).catch(() => null),
      new Promise<null>((r) => setTimeout(() => r(null), 1500)),
    ]);
    deletePage.mutate(
      { pageId: trashedId, spaceId },
      {
        onSuccess: () => {
          forgetLastPage(tenantId, sub, trashedId);
          navigate(parent ? `/p/${parent.id}` : `/spaces/${spaceId}`, { replace: true });
          notify.success(t("toast.pageTrashed"), {
            description: links && links.length > 0 ? t("delete.backlinkWarning", { count: links.length }) : undefined,
            duration: 8000,
            action: {
              label: t("page.undo"),
              // mutateAsync: react-query drops per-call callbacks once the observer unmounts, which it
              // has by the time Undo is pressed.
              onClick: () => {
                restorePage.mutateAsync({ pageId: trashedId, spaceId }).then(
                  (r) => {
                    notify.success(t(r?.reparented ? "spaceTrash.restoredReparented" : "spaceTrash.restored"));
                    navigate(`/p/${trashedId}`);
                  },
                  () => notify.error(t("toast.actionFailed")),
                );
              },
            },
          });
        },
        onError: problemToast(t),
      },
    );
  };
  const controls: PageControlsProps = {
    canEdit,
    // Keeps the edit slot stable while capability resolves.
    capabilityPending: !!pageId && pageQ.isPending,
    editing,
    onEdit: () => setEditing(true),
    onDone: () => setEditing(false),
    pageId,
    spaceId,
    publishState,
    canPublish: !!published?.hasUnpublishedChanges,
    onPublish: canEdit ? publishPage : undefined,
    publishing: publish.isPending,
    vim: effectiveVim,
    vimForcedOff,
    onToggleVim: toggleVim,
    displayMode,
    onCycleDisplayMode: cycleDisplayMode,
    onSetDisplayMode: setDisplayMode,
    showVimToggle,
    // Undefined hides the item. The server re-checks every action.
    onShare: page?.canManage || page?.canShareLinks ? () => setSharing(true) : undefined,
    // Restrictions and freeze are manager-only.
    onRestrict: page?.canManage && pageId ? () => setRestricting(true) : undefined,
    onFreeze: page?.canManage && pageId ? () => setFreezing(true) : undefined,
    // Permanent deletion lives in the trash screen (pageDeleteEntries).
    onDelete: (page?.canManage || page?.canTrash) && pageDeleteEntries(deleteMode).trash ? () => { void trashCurrentPage(); } : undefined,
    onDeleteForever: page?.canManage && pageDeleteEntries(deleteMode).forever ? () => setDeletingForever(true) : undefined,
    // A new page seeded from this one's published content, opened in edit mode.
    onDuplicate: spaceId && pageId && canEdit ? () => {
      if (duplicatePage.isPending) return; // guards a click queued before the re-render
      duplicatePage.mutate(
        { spaceId, title: `${page?.title ?? "Untitled"} (copy)`, fromPageId: pageId },
        { onSuccess: (p: { id: string } | null) => { if (p) navigate(`/p/${p.id}?edit=1`); }, onError: problemToast(t, "page.duplicateFailed") },
      );
    } : undefined,
    duplicating: duplicatePage.isPending,
    onSaveTemplate: spaceId && pageId ? () => setSavingTemplate(true) : undefined,
    commentsOpen,
    onToggleComments: toggleComments,
    openComments,
    tocOpen: tocToggle.pressed,
    onToggleToc: tocToggle.toggle,
    historyOpen,
    onHistory: toggleHistory,
    onAttachments: toggleAttachments,
    onRelated: pageId ? toggleRelated : undefined,
    onAnalytics: page?.canManage && pageId ? toggleAnalytics : undefined,
    onAssistant: pageId && aiCapability.data?.available ? toggleAssistant : undefined,
    // In-flight flags give feedback until the browser's download or print dialog appears.
    onExport: () => {
      if (!pageId || exportingMd) return;
      setExportingMd(true);
      void downloadPageExport(token, pageId).finally(() => setExportingMd(false));
    },
    exporting: exportingMd,
    // Rendered in the browser so the file matches the screen. The server route is for API clients.
    onExportHtml: () => {
      if (exportingHtml) return;
      const md = exportSource();
      setExportingHtml(true);
      const done = md.trim()
        ? downloadBrowserExport(md, page?.title ?? "Untitled", exportHosts)
        : pageId ? downloadPageExport(token, pageId, "html") : Promise.resolve();
      void done.finally(() => setExportingHtml(false));
    },
    exportingHtml,
    onPrint: () => {
      if (printing) return;
      const md = exportSource();
      if (md.trim()) {
        setPrinting(true);
        void printBrowserExport(md, page?.title ?? "Untitled", exportHosts).finally(() => setPrinting(false));
      } else {
        window.print();
      }
    },
    printing,
    dirtySignal: dirtySig,
  };
  const headerSpace = pageSpace ?? activeSpace;
  return (
    <AppShell sidebar={<Sidebar />} search={<SearchBox />} onLogout={logout}>
      <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      <PageHeaderBar
        controls={controls}
        leading={(
          <Breadcrumbs
            spaceId={spaceId}
            spaceName={pageIdOverride ? homeSpaceName ?? headerSpace?.name : headerSpace?.name}
            homePageId={headerSpace?.homePageId}
            pageId={pageId}
            title={page?.title ?? ""}
            icon={pageIcon.icon}
            isHome={!!pageIdOverride}
            compact={!isDesktop}
          />
        )}
        presence={<PresenceFacepile awareness={awareness} max={isDesktop ? 5 : 3} />}
      />
      {/* Positioned, so a right panel between md and lg overlays this row instead of docking. */}
      <div style={{ display: "flex", flex: 1, minHeight: 0, position: "relative" }}>
        {/* minWidth 0: otherwise a wide table or code line widens the pane instead of scrolling. */}
        <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, minWidth: 0 }}>
          <div className="relative" style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
            {/* The band sits over the editor so content scrolls under its fade. pointer-events-none lets
                clicks reach the first lines through the gradient. pb-6 is the fade zone. */}
            <div ref={bandRef} data-testid="page-band" className="pointer-events-none absolute inset-x-0 top-0 z-20 pb-6">
              <BandFade />
              <div className="pointer-events-auto relative mx-auto flex w-full max-w-[740px] items-center gap-3 px-6 pt-6">
                {page?.private && <Lock size={16} className="mt-1 flex-none self-start text-fg-dim" data-testid="title-private-lock" aria-label={t("sidebar.private")} />}
                {/* Shown to any viewer: freeze only removes access, so the badge reveals nothing. */}
                {page?.frozen && (
                  <Snowflake size={16} className="mt-1 flex-none self-start text-fg-dim" data-testid="title-frozen-badge"
                    aria-label={page.frozen === "full" ? t("page.frozenFull") : t("page.frozenGuests")}>
                    <title>{page.frozen === "full" ? t("page.frozenFull") : t("page.frozenGuests")}</title>
                  </Snowflake>
                )}
                {!pageIdOverride && <PageIconControl icon={pageIcon.icon} onChange={pageIcon.setIcon} />}
                <div className="group/title relative min-w-0 flex-1">
                  {/* The space home's title comes from the space name and cannot be renamed. Not `page.title`:
                      a stored title may carry an old localized suffix. */}
                  <PageTitle
                    title={pageIdOverride ? t("spaceHome.title", { name: homeSpaceName ?? activeSpace?.name ?? "" }) : page?.title ?? ""}
                    onRename={canEdit && spaceId && !pageIdOverride ? (title) => renamePage.mutate({ pageId: pageId!, spaceId, title }, {
                      onSuccess: () => notify.success(t("toast.saved")),
                      onError: problemToast(t),
                    }) : undefined}
                  />
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <PageMeta createdBy={page?.createdBy} updatedBy={page?.updatedBy} updatedAt={page?.updatedAt} createdByName={page?.createdByName} createdByHasAvatar={page?.createdByHasAvatar} updatedByName={page?.updatedByName} updatedByHasAvatar={page?.updatedByHasAvatar} />
                    {/* mt-1 matches PageMeta so the ring aligns with the meta text. */}
                    <span className="mt-1 inline-flex self-center" data-testid="band-task-ring"><ProgressRing done={taskProgress.done} total={taskProgress.total} animKey={pageId} /></span>
                    <DocStatsLabel stats={docStats} />
                  </div>
                </div>
                {/* Shown at every width, as it carries the publish state. The margin centres the pill on the
                    title's first line. */}
                <div className="mt-[10px] shrink-0 self-start"><PageStatus {...controls} onToggleToc={undefined} /></div>
              </div>
            </div>
            <BodyPlaceholder
              loading={(pageQ.isLoading || publishedQ.isLoading) && !editing}
              empty={!editing && !pageQ.isLoading && !publishedQ.isLoading && !(published?.publishedMd ?? "").trim()}
              canEdit={canEdit}
              onEdit={() => setEditing(true)}
              neverPublished={published != null && published.publishedMd == null}
            />
            <Editor key={docName} docName={docName} pageId={pageId} backlinksFooter token={getCollabToken} onLiveness={onLiveness} onUnsyncedChanges={onUnsyncedChanges} onAwareness={onAwareness} collabUrl={COLLAB_URL} user={user} capability={capability} apiToken={token} publishedMd={published?.publishedMd ?? null} editing={editing} preparing={!!pageId && pageQ.isPending} vim={effectiveVim} displayMode={editorMode} onUploadImage={onUploadImage} aiAvailable={!!aiCapability.data?.available} inlineComments={inlineComments} anchorGetterRef={anchorGetterRef} docTextRef={docTextRef} iconWriterRef={pageIcon.iconWriterRef} linkAppenderRef={linkAppenderRef} onDraftIcon={pageIcon.onDraftIcon} onHeadings={onHeadings} onActiveHeading={onActiveHeading} onVisibleHeadings={onVisibleHeadings} onScrollActivity={onScrollActivity} tocJumpRef={tocJumpRef} onTaskProgress={onTaskProgress} onDocStats={setDocStats} dirtySignal={dirtySig} onExitEdit={exitEdit} onPublish={publishPage} onPublishStay={publishPageStay} onToggleTask={canEdit ? onToggleTask : undefined} />
            {/* The live CM body is virtualised and would print one screenful, so print uses this. */}
            <PrintSurface md={published?.publishedMd ?? null} title={page?.title ?? ""} diagram={exportHosts?.diagram} />
            {/* TOC rail on wide screens, overlay on narrow. The rail yields to an open right panel, which
                shares its zone and would otherwise swallow the panel's clicks. */}
            <TocChrome
              headings={headings}
              activeFrom={activeHeading}
              visibleFroms={visibleHeadings}
              depth={tocDepth}
              // Reflect the heading in the URL hash without adding history entries.
              onJump={(f) => { tocJumpRef.current?.(f); const h = headings.find((x) => x.from === f); if (h) replaceHashWith(h.slug); }}
              subscribeScroll={subscribeTocScroll}
              isWide={isWide}
              tocOn={tocOn}
              phone={!isDesktop}
              sheetOpen={tocToggle.sheetOpen}
              onSheetOpenChange={tocToggle.setSheetOpen}
              railEnabled={!commentsOpen && !historyOpen && !attachmentsOpen && !relatedOpen && !analyticsOpen && !assistantOpen}
            />
          </div>
        </div>
        {pageId && commentsOpen && <Suspense fallback={null}><CommentsPanel pageId={pageId} canComment={page?.canComment ?? false} anchorGetterRef={anchorGetterRef} onClose={closeComments} /></Suspense>}
        {pageId && historyOpen && <Suspense fallback={null}><HistoryPanel pageId={pageId} canRestore={capability === "edit"} canModerate={page?.canModerate ?? false} onCompare={openDiff} onClose={closeHistory} /></Suspense>}
        {pageId && attachmentsOpen && <Suspense fallback={null}><AttachmentsPanel pageId={pageId} readOnly={capability !== "edit"} onClose={closeAttachments} /></Suspense>}
        {pageId && analyticsOpen && <Suspense fallback={null}><AnalyticsRightPanel pageId={pageId} onClose={closeAnalytics} /></Suspense>}
        {pageId && relatedOpen && <Suspense fallback={null}><RelatedPanel pageId={pageId} onClose={closeRelated} onLink={canEdit ? (id, title) => linkAppenderRef.current?.(id, title) ?? false : undefined} /></Suspense>}
        {pageId && assistantOpen && <Suspense fallback={null}><AssistantPanel pageId={pageId} chat={assistantChat} onClose={closeAssistant} /></Suspense>}
      </div>
      </div>
      {pageId && diffRevId && <Suspense fallback={null}><DiffModal pageId={pageId} revId={diffRevId} onClose={closeDiff} /></Suspense>}
      <ShareDialog pageId={sharing ? pageId ?? null : null} onClose={() => setSharing(false)}
        onOpenRestrictions={() => setRestricting(true)} onOpenFreeze={() => setFreezing(true)} />
      <PageRestrictionsDialog pageId={restricting ? pageId ?? null : null} onClose={() => setRestricting(false)} />
      <PageFreezeDialog pageId={freezing ? pageId ?? null : null} onClose={() => setFreezing(false)} />
      <SaveTemplateDialog
        open={savingTemplate}
        pageId={savingTemplate ? pageId ?? null : null}
        spaceId={spaceId ?? null}
        defaultName={page?.title ?? ""}
        onClose={() => setSavingTemplate(false)}
      />
      {/* Irreversible: typing the page title to confirm gates the button. */}
      <ConfirmDialog
        open={deletingForever}
        title={t("sidebar.deleteForeverTitle")}
        message={t("sidebar.deleteForeverConfirm", { name: page?.title || t("common.untitled") })}
        confirmLabel={t("sidebar.deleteForever")}
        confirmTestId="confirm-delete-page-forever"
        typedConfirmText={page?.title || t("common.untitled")}
        warning={<DeleteBacklinkWarning pageId={deletingForever ? pageId ?? null : null} onNavigate={() => setDeletingForever(false)} />}
        onClose={() => setDeletingForever(false)}
        onConfirm={() => {
          setDeletingForever(false);
          if (!pageId || !spaceId) return;
          directDeletePage.mutate(
            { pageId, spaceId },
            {
              onSuccess: () => { forgetLastPage(tenantId, sub, pageId); notify.success(t("toast.pageDeletedForever")); navigate("/", { replace: true }); },
              onError: problemToast(t),
            },
          );
        }}
      />
    </AppShell>
  );
}

// Guest route: /share/:linkId. The unguessable link id is exchanged for a short-lived guest token,
// then the editor opens (read-only for view links).
function ShareRoute() {
  const { t } = useTranslation();
  const { linkId } = useParams<{ linkId: string }>();
  // A wrong and a missing password look alike, so there is no oracle. "unavailable" is separate from
  // "denied" because the right action is to retry. Asking for a new link would not help.
  const [state, setState] = useState<{ status: "loading" | "denied" | "unavailable" | "password" | "ok"; minted?: GuestToken; error?: "wrong" | "throttled" }>({
    status: "loading",
  });
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const attempt = useCallback((pw?: string) => {
    if (!linkId) { setState({ status: "denied" }); return; }
    setSubmitting(true);
    fetchGuestToken(linkId, pw).then((minted) => {
      setSubmitting(false);
      // After a submit, a wrong password or 429 keeps the prompt.
      if (minted === "password_required") setState({ status: "password", error: "wrong" });
      else if (minted === "rate_limited") setState({ status: "password", error: "throttled" });
      else if (minted === "unavailable") setState({ status: "unavailable" });
      else setState(minted ? { status: "ok", minted } : { status: "denied" });
    // The catch covers unexpected failures so the screen never stays on the skeleton.
    }).catch(() => { setSubmitting(false); setState({ status: "unavailable" }); });
  }, [linkId]);

  useEffect(() => {
    let cancelled = false;
    if (!linkId) { setState({ status: "denied" }); return; }
    // The first attempt has no password, and the server does not count it toward the throttle.
    fetchGuestToken(linkId).then((minted) => {
      if (cancelled) return;
      if (minted === "password_required") setState({ status: "password" });
      else if (minted === "rate_limited") setState({ status: "password", error: "throttled" });
      else if (minted === "unavailable") setState({ status: "unavailable" });
      else setState(minted ? { status: "ok", minted } : { status: "denied" });
    }).catch(() => { if (!cancelled) setState({ status: "unavailable" }); });
    return () => { cancelled = true; };
  }, [linkId]);

  if (state.status === "loading") {
    return <AppShell><ShellLoading /></AppShell>;
  }
  if (state.status === "password") {
    return (
      <AppShell>
        <div className="mx-auto mt-16 flex max-w-sm flex-col gap-3 p-4" data-testid="share-password-form">
          <h2 className="text-[length:var(--text-lg)] font-semibold">{t("share.passwordTitle")}</h2>
          <p className="text-fg-dim">{t("share.passwordPrompt")}</p>
          <form onSubmit={(e) => { e.preventDefault(); if (password) attempt(password); }} className="flex flex-col gap-2">
            <Input type="password" value={password} autoFocus aria-label={t("share.passwordLabel")} data-testid="share-password-input" onChange={(e) => setPassword(e.target.value)} />
            {state.error === "wrong" && <p className="text-[var(--danger)]" data-testid="share-password-error">{t("share.passwordWrong")}</p>}
            {state.error === "throttled" && <p className="text-[var(--danger)]" data-testid="share-password-throttled">{t("share.passwordThrottled")}</p>}
            <Button variant="primary" type="submit" disabled={!password || submitting} data-testid="share-password-submit">{t("share.passwordSubmit")}</Button>
          </form>
        </div>
      </AppShell>
    );
  }
  // Retry re-runs the exchange with the password already typed.
  if (state.status === "unavailable") {
    return (
      <AppShell>
        <div className="mx-auto mt-16 flex max-w-sm flex-col items-start gap-3 p-4" data-testid="share-unavailable">
          <p className="m-0">{t("share.unavailable")}</p>
          <Button variant="primary" disabled={submitting} data-testid="share-unavailable-retry"
            onClick={() => { setState({ status: "loading" }); attempt(password || undefined); }}>
            {t("share.unavailableRetry")}
          </Button>
        </div>
      </AppShell>
    );
  }
  if (state.status === "denied" || !state.minted) {
    return <AppShell><div style={{ padding: 16 }}>{t("share.invalid")}</div></AppShell>;
  }
  // The guest token becomes a session here, and the token itself is not passed down.
  return <GuestSessionHost linkId={linkId!} minted={state.minted} />;
}

/**
 * Owns one guest session while the share link is open. The session and its getters are built once:
 * the editor keys its collab effects on them, so a new identity would discard the guest's work.
 * A space link (docName t:<tenant>:s:<spaceId>) shows the space, and a page link shows the page.
 */
function GuestSessionHost({ linkId, minted }: { linkId: string; minted: GuestToken }) {
  const [current, setCurrent] = useState(minted);
  const sessionRef = useRef<GuestSession | null>(null);
  sessionRef.current ??= makeGuestSession(linkId, minted, setCurrent);
  const session = sessionRef.current;
  // Ref-stable, so effects never see a new identity.
  const getTokenRef = useRef<(() => Promise<string>) | null>(null);
  getTokenRef.current ??= () => session.getToken();
  const apiBearerRef = useRef<(() => string) | null>(null);
  apiBearerRef.current ??= () => session.current();

  const live = { ...current, token: "" }; // the token travels through the session, never as a prop
  return live.docName.includes(":s:")
    ? <GuestSpace minted={live} getToken={getTokenRef.current!} apiBearer={apiBearerRef.current!} registerReconnect={session.onReconnect} />
    : <GuestPage minted={live} getToken={getTokenRef.current!} apiBearer={apiBearerRef.current!} registerReconnect={session.onReconnect} />;
}

// Space-link guest reader: the space's page tree in the sidebar, pages in the content area. The tree
// comes from GET /spaces/:id/pages, gated per page on the share link. GuestSidebar is read-only.
function GuestSpace({ minted, getToken, apiBearer, registerReconnect }: { minted: GuestToken; getToken: () => Promise<string>; apiBearer: () => string; registerReconnect: (fn: (() => void) | null) => void }) {
  const { t } = useTranslation();
  // The token lives in the session: `apiBearer` is read per request, `getToken` per connection.
  const token = apiBearer;
  const { docName, capability } = minted;
  const m = /^t:(.+?):s:(.+)$/.exec(docName);
  const tenant = m?.[1] ?? "";
  const spaceId = m?.[2] ?? "";
  const [pages, setPages] = useState<Page[] | null>(null);
  // Separate from an empty tree, so an outage shows a retry instead of "no pages".
  const [pagesError, setPagesError] = useState(false);
  const [space, setSpace] = useState<{ name: string; iconImageUrl: string | null; homePageId?: string | null } | null>(null);
  const landedHome = useRef(false); // default to the home once, never hijack later navigation
  const [openId, setOpenId] = useState<string | null>(null);
  // Opaque cursor while part of the tree is unexplored.
  const [pagesNextCursor, setPagesNextCursor] = useState<string | undefined>(undefined);
  const [loadingMorePages, setLoadingMorePages] = useState(false);
  // Anchors for readable pages under a parent the guest cannot read.
  const [placeholders, setPlaceholders] = useState<GuestPlaceholder[]>([]);

  const refreshPages = useCallback(() => {
    setPagesError(false);
    apiFetch<{ pages: Page[]; placeholders?: GuestPlaceholder[]; truncated: boolean; nextCursor?: string }>(`/spaces/${encodeURIComponent(spaceId)}/pages`, token)
      .then((r) => {
        setPages(r?.pages ?? []);
        setPlaceholders(r?.placeholders ?? []);
        setPagesNextCursor(r?.nextCursor);
      })
      .catch(() => setPagesError(true));
  }, [spaceId, token]);

  // "Load more": continues from the cursor. Anchors merge by token, and pages dedupe by id because
  // the server may overshoot slightly mid-anchor.
  const loadMoreGuestPages = useCallback(() => {
    // Returned so MoreRow can show its loading state.
    if (!pagesNextCursor || loadingMorePages) return Promise.resolve();
    setLoadingMorePages(true);
    const qs = new URLSearchParams({ cursor: pagesNextCursor });
    return apiFetch<{ pages: Page[]; placeholders?: GuestPlaceholder[]; truncated: boolean; nextCursor?: string }>(
      `/spaces/${encodeURIComponent(spaceId)}/pages?${qs}`, token,
    )
      .then((r) => {
        if (!r) return;
        setPages((prev) => {
          const seen = new Set((prev ?? []).map((p) => p.id));
          return [...(prev ?? []), ...r.pages.filter((p) => !seen.has(p.id))];
        });
        setPlaceholders((prev) => {
          const byToken = new Map(prev.map((ph) => [ph.token, ph]));
          for (const ph of r.placeholders ?? []) {
            const had = byToken.get(ph.token);
            if (!had) { byToken.set(ph.token, ph); continue; }
            const seen = new Set(had.pages.map((p) => p.id));
            byToken.set(ph.token, { ...had, pages: [...had.pages, ...ph.pages.filter((p) => !seen.has(p.id))] });
          }
          return [...byToken.values()];
        });
        setPagesNextCursor(r.nextCursor);
      })
      .finally(() => setLoadingMorePages(false));
  }, [spaceId, token, pagesNextCursor, loadingMorePages]);

  // Guest "new page" (edit links only) creates an "Untitled" page and opens it in edit mode. A 429
  // means the created-page cap was hit.
  const [createdId, setCreatedId] = useState<string | null>(null);
  const createGuestPage = useCallback(async () => {
    try {
      const page = await apiFetch<Page>(`/spaces/${encodeURIComponent(spaceId)}/pages`, token, {
        method: "POST",
        body: JSON.stringify({ title: "Untitled" }), // same as the member new page
      });
      refreshPages();
      if (page) { setCreatedId(page.id); setOpenId(page.id); }
    } catch (e) {
      notify.error(t((e as { status?: number }).status === 429 ? "share.newPageRateLimited" : "share.newPageFailed"));
    }
  }, [spaceId, token, refreshPages, t]);

  useEffect(() => {
    let cancelled = false;
    apiFetch<{ pages: Page[]; placeholders?: GuestPlaceholder[]; truncated: boolean; nextCursor?: string }>(`/spaces/${encodeURIComponent(spaceId)}/pages`, token)
      .then((r) => { if (!cancelled) { setPages(r?.pages ?? []); setPlaceholders(r?.placeholders ?? []); setPagesNextCursor(r?.nextCursor); } })
      .catch(() => { if (!cancelled) { setPages([]); setPlaceholders([]); setPagesError(true); } });
    // Best-effort space name and icon. On failure the sidebar keeps its generic label.
    apiFetch<{ name: string; iconImageUrl: string | null; homePageId?: string | null }>(`/spaces/${encodeURIComponent(spaceId)}/info`, token)
      .then((r) => {
        if (cancelled || !r) return;
        setSpace(r);
        // Open the space home once, if visible and nothing is open yet.
        if (r.homePageId && !landedHome.current) { landedHome.current = true; setOpenId((prev) => prev ?? r.homePageId!); }
      })
      .catch(() => { /* keep the fallback label */ });
    return () => { cancelled = true; };
  }, [spaceId, token]);

  // Pages open with the space token and its capability, and the server re-checks access.
  const pageMinted: GuestToken | null = openId
    ? { token: "", docName: `t:${tenant}:p:${openId}`, capability, readOnly: capability !== "edit" }
    : null;

  return (
    <AppShell
      sidebar={<GuestSidebar pages={pages ?? []} placeholders={placeholders} loading={pages == null && !pagesError} space={space ?? undefined} openId={openId} onOpen={setOpenId} onCreate={capability === "edit" ? createGuestPage : undefined} homePageId={space?.homePageId ?? null} error={pagesError} onRetry={refreshPages} onLoadMore={pagesNextCursor ? loadMoreGuestPages : undefined} loadMoreCursor={pagesNextCursor} />}
      // The server limits guest search to the link's space and checks every hit.
      search={<SearchBox guestToken={token()} onNavigate={setOpenId} />}
    >
      {pageMinted ? (
        // Keyed on the page id so switching pages remounts the editor.
        <GuestPageContent registerReconnect={registerReconnect} key={openId} minted={pageMinted} getToken={getToken} apiBearer={apiBearer} startEditing={openId === createdId} onTitleChange={refreshPages} onOpenPage={setOpenId} />
      ) : pages == null ? (
        <ShellLoading />
      ) : (
        <div className="flex h-full items-center justify-center p-8 text-center text-fg-dim" data-testid="guest-space-welcome">
          {t("share.spacePickPrompt")}
        </div>
      )}
    </AppShell>
  );
}

// A shared page for an anonymous guest, without the AppShell. View links render the published
// snapshot without collab, so the live draft never reaches a view guest. Edit links join the draft.
function GuestPageContent({ minted, getToken, apiBearer, registerReconnect, onBack, startEditing = false, onTitleChange, onOpenPage }: { minted: GuestToken; getToken: () => Promise<string>; apiBearer: () => string; registerReconnect: (fn: (() => void) | null) => void; onBack?: () => void; startEditing?: boolean; onTitleChange?: () => void; onOpenPage?: (id: string) => void }) {
  const { t } = useTranslation();
  const token = apiBearer;
  const { docName, capability } = minted;
  const extSettled = useExtensionStateSettled();
  const pageId = docName.replace(/^t:.+?:p:/, "");
  // Image uploads for edit-link guests only.
  const onUploadImage = useMemo(() => guestImageUploader(capability, pageId, token), [capability, pageId, token]);
  const [guest] = useState(() => ({ name: t("collab.guest"), color: colorFromString(`guest-${Math.random()}`), picture: null }));
  const [publishedMd, setPublishedMd] = useState<string | null>(null);
  const [hasUnpublishedChanges, setHasUnpublishedChanges] = useState(false);
  // Set on success and failure, so a denied guest sees the empty view instead of a skeleton.
  const [publishedLoaded, setPublishedLoaded] = useState(false);
  const [neverPublished, setNeverPublished] = useState(false);
  const [pageTitle, setPageTitle] = useState("");
  // The server sends only a flag and leaves out the space name, so a page link does not disclose the space.
  const [isHome, setIsHome] = useState(false);
  const [publishing, setPublishing] = useState(false);
  // Guest comments are page-level only, and the server re-checks each request.
  const [canComment, setCanComment] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const anchorGetterRef = useRef<AnchorGetter | null>(null);
  // Similar pages within the link's reach, offered in the space-link reader.
  const [similarOpen, setSimilarOpen] = useState(false);
  const guestLinkAppenderRef = useRef<((pageId: string, title: string) => boolean) | null>(null);
  const { on: tocOn, setOn: setTocOn, depth: tocDepth } = useTocPref();
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [activeHeading, setActiveHeading] = useState<number | null>(null);
  const [visibleHeadings, setVisibleHeadings] = useState<number[]>([]);
  const tocJumpRef = useRef<((from: number) => void) | null>(null);
  const onHeadings = useCallback((h: Heading[]) => setHeadings((prev) => (sameHeadings(prev, h) ? prev : h)), []);
  const onActiveHeading = useCallback((f: number | null) => setActiveHeading(f), []);
  const onVisibleHeadings = useCallback((f: number[]) => setVisibleHeadings(f), []);
  const tocJump = useCallback((f: number) => tocJumpRef.current?.(f), []);
  useHeadingHashLanding(headings, tocJump);
  const tocScrollListeners = useRef(new Set<() => void>());
  const onScrollActivity = useCallback(() => { tocScrollListeners.current.forEach((fn) => fn()); }, []);
  const subscribeTocScroll = useCallback((fn: () => void) => { tocScrollListeners.current.add(fn); return () => { tocScrollListeners.current.delete(fn); }; }, []);
  const canEdit = capability === "edit";
  // Only an edit link can change the icon.
  const pageIcon = usePageIcon({ publishedMd, canEdit: canEdit && !isHome });
  const [editing, setEditing] = useState(startEditing && capability === "edit");
  const [vim, toggleVim] = useVimPref();
  useEffect(() => { reflectEditing(editing); return () => reflectEditing(false); }, [editing]);
  useVimToggleShortcut(toggleVim, editing, resolveKey("editor.toggleVim", undefined));
  const [displayMode, cycleDisplayMode, setDisplayMode] = useDisplayMode();
  useDisplayModeShortcut(cycleDisplayMode, editing, resolveKey("editor.cycleDisplayMode", undefined));
  const isDesktop = useMediaQuery("(min-width: 768px)");
  const isWide = useMediaQuery("(min-width: 1200px)");
  const tocToggle = useTocToggle(tocOn, setTocOn, !isDesktop);
  const coarsePointer = useMediaQuery("(pointer: coarse)");
  const vimForcedOff = coarsePointer;
  const effectiveVim = vim && !vimForcedOff;

  const reloadPublished = useCallback(() => {
    apiFetch<{ title?: string; isHome?: boolean; publishedMd: string | null; canComment?: boolean; hasUnpublishedChanges?: boolean }>(`/pages/${encodeURIComponent(pageId)}/published`, token)
      .then((r) => { setPublishedMd(r?.publishedMd ?? null); setNeverPublished(r != null && r.publishedMd == null); setPageTitle(r?.title ?? ""); setIsHome(!!r?.isHome); setCanComment(!!r?.canComment); setHasUnpublishedChanges(!!r?.hasUnpublishedChanges); })
      .catch(() => { /* denied/expired → empty view */ })
      .finally(() => setPublishedLoaded(true));
  }, [pageId, token]);
  useEffect(() => { reloadPublished(); }, [reloadPublished]);
  // Poll the publish state while editing, as `usePublished` does for members.
  useEffect(() => {
    if (!editing || !canEdit) return;
    const id = setInterval(reloadPublished, 1500);
    return () => clearInterval(id);
  }, [editing, canEdit, reloadPublished]);
  // Record one view per page open. Guest views are aggregated, never named.
  const viewSignaledRef = useRef<string | null>(null);
  useEffect(() => {
    if (!pageId || editing || viewSignaledRef.current === pageId) return;
    viewSignaledRef.current = pageId;
    apiFetch(`/pages/${encodeURIComponent(pageId)}/view`, token, { method: "POST" }).catch(() => {});
  }, [pageId, editing, token]);

  // Edit-link guests can rename, and the server re-checks edit access.
  const renameGuestPage = useCallback((title: string) => {
    apiFetch<{ title: string }>(`/pages/${encodeURIComponent(pageId)}`, token, { method: "PATCH", body: JSON.stringify({ title }) })
      .then((r) => { setPageTitle(r?.title ?? title); notify.success(t("toast.saved")); onTitleChange?.(); })
      .catch(problemToast(t));
  }, [pageId, token, t, onTitleChange]);

  // Keeps --wks-band-h current, as on the member surface.
  const scrollAwayBandRef = useScrollAwayBand(!isDesktop);
  const bandRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const parent = el.parentElement;
    if (!parent) return;
    scrollAwayBandRef(el);
    const set = () => parent.style.setProperty("--wks-band-h", `${Math.ceil(el.getBoundingClientRect().height)}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => { ro.disconnect(); parent.style.removeProperty("--wks-band-h"); scrollAwayBandRef(null); };
  }, [scrollAwayBandRef]);

  // As the member toggle: reload only after the last pending flip.
  const pendingTogglesRef = useRef(0);
  const onToggleTask = useCallback(
    (index: number, flip: TaskFlip, checked: boolean) => {
      pendingTogglesRef.current += 1;
      const settle = () => {
        pendingTogglesRef.current -= 1;
        if (pendingTogglesRef.current === 0) reloadPublished();
      };
      // Send the target state (`checked` is the pre-click state) so the server can tell a folded flip
      // from one that never arrived.
      return saveTaskToggle(flip, () => apiFetch<{ publishedAt: string | null }>(`/pages/${encodeURIComponent(pageId)}/tasks/toggle`, token, {
        method: "POST",
        body: JSON.stringify({ index, to: !checked }),
      })).then(() => { settle(); }).catch((e) => {
        settle();
        const err = e as { status?: number; code?: string } | null;
        if (err?.status === 409 && err.code === "task_burst") return undefined; // transient, so keep the flip
        const notStored = err?.status === 409 && err.code === "task_not_stored";
        const dirty = err?.status === 409 && !notStored;
        notify.error(t(notStored ? "toast.taskToggleNotStored" : dirty ? "toast.taskToggleDirty" : "toast.actionFailed"));
        throw e; // let the editor revert the optimistic flip
      });
    },
    [pageId, token, reloadPublished, t],
  );

  // Liveness gates publish: an expired guest must not be told a draft was published.
  const [liveness, setLiveness] = useState<Liveness>({ live: false, reason: "connecting" });
  const onLiveness = useCallback((s: Liveness) => setLiveness(s), []);
  const livenessRef = useRef(liveness);
  livenessRef.current = liveness;
  const [awareness, setAwareness] = useState<AwarenessLike | null>(null);
  const onAwareness = useCallback((a: AwarenessLike | null) => setAwareness(a), []);
  // No page-switch reset needed for these signals: this component remounts per page.
  const unsyncedSig = useRef(createUnsyncedSignal()).current;
  const unsynced = useUnsynced(unsyncedSig);
  const onUnsyncedChanges = useCallback((v: boolean) => unsyncedSig.set(v), [unsyncedSig]);
  // Warn before closing the tab would discard unsent edits.
  useBeforeUnloadGuard(unsynced);
  useNotLiveToast(`notlive:guest:${pageId}`, toastReason({ canEdit, reason: liveness.reason, unsynced }), liveness.live);
  const dirtySig = useRef(createDirtySignal()).current;

  // `:w` publishes and stays. `:wq` and the toolbar button return to view.
  const onPublish = useCallback(async (opts?: { stay?: boolean }) => {
    // Read from a ref: the editor captures this callback at mount.
    if (!livenessRef.current.live) { notify.error(t("toast.publishBlockedNotLive")); return; }
    setPublishing(true);
    try {
      await apiFetch(`/pages/${encodeURIComponent(pageId)}/publish`, token, { method: "POST" });
      notify.success(t("toast.published"));
      dirtySig.set(false);
      if (!opts?.stay) setEditing(false);
    } catch (e) {
      notifyProblem(e, t, "toast.publishFailed");
    }
    setPublishing(false);
    reloadPublished();
  }, [pageId, token, t, reloadPublished, dirtySig]);
  // Fire-and-forget for the Editor's () => void contract. :q exits without publishing.
  const publishForEditor = useCallback(() => { void onPublish(); }, [onPublish]);
  const publishForEditorStay = useCallback(() => { void onPublish({ stay: true }); }, [onPublish]); // vim :w
  const exitEdit = useCallback(() => setEditing(false), []);
  // View-link guests get the progress ring too, computed from the published body.
  const [taskProgress, setTaskProgress] = useState<{ done: number; total: number }>({ done: 0, total: 0 });
  const onTaskProgress = useCallback((p: { done: number; total: number }) => setTaskProgress((prev) => (prev.done === p.done && prev.total === p.total ? prev : p)), []);
  const [docStats, setDocStats] = useState<DocStats>(EMPTY_DOC_STATS);

  // Guests never see "draft": their pages are published, or created published.
  const publishState: "unpublished" | null = canEdit && hasUnpublishedChanges ? "unpublished" : null;

  const controls: PageControlsProps = {
    canEdit,
    editing,
    onEdit: () => setEditing(true),
    onDone: () => setEditing(false),
    vim: effectiveVim,
    vimForcedOff,
    onToggleVim: toggleVim,
    displayMode,
    onCycleDisplayMode: cycleDisplayMode,
    onSetDisplayMode: setDisplayMode,
    publishState,
    canPublish: true,
    onPublish: canEdit ? publishForEditor : undefined,
    publishing,
    // Any viewer can read comments. The composer is gated on canComment.
    commentsOpen,
    onToggleComments: () => { setSimilarOpen(false); setCommentsOpen((o) => !o); },
    onRelated: onOpenPage ? () => { setCommentsOpen(false); setSimilarOpen((o) => !o); } : undefined,
    tocOpen: tocToggle.pressed,
    onToggleToc: tocToggle.toggle,
    dirtySignal: dirtySig,
  };
  return (
      <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
        {/* No ancestor trail for guests: a link may grant a page without its parents. */}
        <PageHeaderBar
          controls={controls}
          leading={(
            <div className="flex min-w-0 items-center gap-1">
              {onBack && (
                <button type="button" onClick={onBack} data-testid="guest-space-back"
                  className="inline-flex h-8 flex-none items-center gap-1 rounded-md px-2 text-sm text-fg-dim hover:bg-panel-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
                  <ArrowLeft size={14} aria-hidden="true" />
                  {t("share.backToSpace")}
                </button>
              )}
              <BreadcrumbTrail head={[]} hidden={[]} tail={[{ id: pageId, label: (isHome ? t("spaceHome.title", { name: pageTitle }) : pageTitle) || t("common.untitled"), to: null }]} />
            </div>
          )}
          presence={<PresenceFacepile awareness={awareness} max={isDesktop ? 5 : 3} />}
        />
        <div className="relative flex min-h-0" style={{ flex: 1 }}>
          <div className="relative min-w-0 flex-1">
            {/* Same title band as the member page, where edit-link guests can rename. */}
            <div ref={bandRef} data-testid="guest-band" className="pointer-events-none absolute inset-x-0 top-0 z-20 pb-6">
              <BandFade />
              <div className="pointer-events-auto relative mx-auto flex w-full max-w-[740px] items-center gap-3 px-6 pt-6">
                {!isHome && <PageIconControl icon={pageIcon.icon} onChange={pageIcon.setIcon} />}
                <div className="group/title relative min-w-0 flex-1" data-testid="guest-title-band">
                  {/* A home page is named by its space, so it cannot be renamed. */}
                  <PageTitle
                    title={isHome ? t("spaceHome.title", { name: pageTitle }) : pageTitle}
                    onRename={canEdit && !isHome ? renameGuestPage : undefined} />
                  {/* Gate the whole row: an empty row would still add its margin. */}
                  {(taskProgress.total > 0 || docStats.minutes > 0) && (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="mt-1 inline-flex self-center" data-testid="band-task-ring"><ProgressRing done={taskProgress.done} total={taskProgress.total} animKey={pageId} /></span>
                      <DocStatsLabel stats={docStats} />
                    </div>
                  )}
                </div>
                {/* Shown at every width. The margin centres the pill on the title's first line. */}
                <div className="mt-[10px] shrink-0 self-start"><PageStatus {...controls} onToggleToc={undefined} /></div>
              </div>
            </div>
            <BodyPlaceholder
              loading={(!publishedLoaded || !extSettled) && !editing}
              empty={publishedLoaded && extSettled && !editing && !(publishedMd ?? "").trim()}
              canEdit={canEdit}
              onEdit={() => setEditing(true)}
              neverPublished={neverPublished}
            />
            {/* guestSurface suppresses member-only sources (backlinks, title links). The Editor mounts after
                the workspace's extension switches load, so the first open does not race them. */}
            {extSettled && <Editor key={docName} docName={docName} pageId={pageId} guestSurface iconWriterRef={pageIcon.iconWriterRef} linkAppenderRef={guestLinkAppenderRef} onDraftIcon={pageIcon.onDraftIcon} token={getToken} onLiveness={onLiveness} onUnsyncedChanges={onUnsyncedChanges} onAwareness={onAwareness} registerReconnect={registerReconnect} collabUrl={COLLAB_URL} user={guest} capability={capability} apiToken={token} publishedMd={publishedMd} editing={editing} vim={effectiveVim} displayMode={displayMode} onUploadImage={onUploadImage} onHeadings={onHeadings} onActiveHeading={onActiveHeading} onVisibleHeadings={onVisibleHeadings} onScrollActivity={onScrollActivity} tocJumpRef={tocJumpRef} onTaskProgress={onTaskProgress} onDocStats={setDocStats} onExitEdit={exitEdit} onPublish={canEdit ? publishForEditor : undefined} onPublishStay={canEdit ? publishForEditorStay : undefined} onToggleTask={canEdit ? onToggleTask : undefined} dirtySignal={dirtySig} />}
            {/* Print surface. The share token lets plantuml render. */}
            <PrintSurface md={publishedMd} title={pageTitle} diagram={pageId ? {
              handles: (lang: string) => lang === "plantuml",
              render: (lang: string, source: string) => makeDiagramRenderer(token, pageId)(lang, source, "light"),
            } : null} />
            <TocChrome
              headings={headings}
              activeFrom={activeHeading}
              visibleFroms={visibleHeadings}
              depth={tocDepth}
              onJump={(f) => { tocJumpRef.current?.(f); const h = headings.find((x) => x.from === f); if (h) replaceHashWith(h.slug); }}
              subscribeScroll={subscribeTocScroll}
              isWide={isWide}
              tocOn={tocOn}
              phone={!isDesktop}
              sheetOpen={tocToggle.sheetOpen}
              onSheetOpenChange={tocToggle.setSheetOpen}
              railEnabled={!commentsOpen}
              railTop="calc(var(--wks-band-h, 0px) + 0.5rem)"
            />
          </div>
          {commentsOpen && <Suspense fallback={null}><CommentsPanel pageId={pageId} canComment={canComment} anchorGetterRef={anchorGetterRef} onClose={() => setCommentsOpen(false)} token={token()} /></Suspense>}
          {similarOpen && onOpenPage && pageId && (
            <GuestSimilarPanel pageId={pageId} token={token} onOpen={(id) => { setSimilarOpen(false); onOpenPage(id); }}
              onLink={canEdit ? (id, title) => guestLinkAppenderRef.current?.(id, title) ?? false : undefined} onClose={() => setSimilarOpen(false)} />
          )}
        </div>
      </div>
  );
}

// The guest's similar-pages panel, fetched with the guest token so the server scopes it to the link.
function GuestSimilarPanel({ pageId, token, onOpen, onLink, onClose }: { pageId: string; token: () => string; onOpen: (id: string) => void; onLink?: (pageId: string, title: string) => boolean; onClose: () => void }) {
  const query = useSimilarPages(pageId, { guestToken: token });
  return <SimilarPagesPanel query={query} onOpen={onOpen} onLink={onLink} onClose={onClose} />;
}

// Page-link guest route: a single page, with no space tree.
function GuestPage({ minted, getToken, apiBearer, registerReconnect }: { minted: GuestToken; getToken: () => Promise<string>; apiBearer: () => string; registerReconnect: (fn: (() => void) | null) => void }) {
  return <AppShell><GuestPageContent registerReconnect={registerReconnect} minted={minted} getToken={getToken} apiBearer={apiBearer} /></AppShell>;
}

function InviteRoute() {
  return <InviteLanding />;
}

// Password reset landing page. Unauthenticated, and sends the user to the login screen when done.
function ResetPasswordRoute() {
  const { t } = useTranslation();
  const token = new URLSearchParams(window.location.search).get("token") ?? "";
  const [done, setDone] = useState(false);
  return (
    <AuthCard testId="reset-card">
      <h1 className="mb-1 text-xl font-semibold">{t("auth.resetTitle")}</h1>
      {done ? (
        <>
          <p className="mb-4 text-sm text-fg-dim" data-testid="reset-done">{t("auth.resetDone")}</p>
          <Button variant="primary" className="w-full" onClick={() => { window.location.href = "/login"; }}>
            {t("auth.signIn")}
          </Button>
        </>
      ) : (
        <>
          <p className="mb-4 text-sm text-fg-dim">{t("auth.resetBody")}</p>
          <SetPasswordForm token={token} mode="reset" onDone={() => setDone(true)} />
        </>
      )}
    </AuthCard>
  );
}

// Public page view for anonymous visitors (GET /public/pages/:id). Does not use useSession, so a
// visit never redirects to login, and non-public pages 404. The body uses the editor's allowlist
// renderer (raw HTML is escaped, hrefs are scheme-checked).
interface PublicChildNode { id: string; title: string; children: PublicChildNode[] }

export interface PublicSpaceContext { name: string; iconImageUrl: string | null }

// The rendered body of a single public page, without chrome.
function PublicPageContent({ pageId, onSpace, onOpenPage }: { pageId: string; onSpace?: (s: PublicSpaceContext | null) => void; onOpenPage?: (id: string) => void }) {
  const { t } = useTranslation();
  // Similar pages, limited to the space's public pages.
  const [similarOpen, setSimilarOpen] = useState(false);
  const similar = useSimilarPages(pageId, { publicReader: true, enabled: similarOpen });
  // A 502 during a restart is "unavailable". "notfound" covers a missing page, and a private one 404s alike.
  const [state, setState] = useState<{ status: "loading" | "notfound" | "unavailable" | "ok"; page?: { id: string; title: string; content: string; noindex: boolean; children: PublicChildNode[]; space?: PublicSpaceContext; copy?: PublicCopyInfo } }>({ status: "loading" });
  // Bumped by the retry button to re-run the load.
  const [reloadKey, setReloadKey] = useState(0);
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);
  const [outerEl, setOuterEl] = useState<HTMLDivElement | null>(null); // non-scrolling positioning context
  const [bandEl, setBandEl] = useState<HTMLDivElement | null>(null);
  const isWide = useMediaQuery("(min-width: 1200px)");
  const scrollAwayBandRef = useScrollAwayBand(useMediaQuery(SCROLL_AWAY_BAND_QUERY));
  useEffect(() => { scrollAwayBandRef(bandEl); }, [bandEl, scrollAwayBandRef]);
  const { on: tocOn, setOn: setTocOn } = useTocPref();
  const tocPhone = useMediaQuery(TOC_SHEET_QUERY);
  const tocToggle = useTocToggle(tocOn, setTocOn, tocPhone);
  // TOC state, driven by wireToc as on the member page.
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [activeFrom, setActiveFrom] = useState<number | null>(null);
  const [visibleFroms, setVisibleFroms] = useState<number[]>([]);
  const tocJumpRef = useRef<((from: number) => void) | null>(null);
  const tocJump = useCallback((f: number) => tocJumpRef.current?.(f), []);
  useHeadingHashLanding(headings, tocJump);
  const tocScrollListeners = useRef(new Set<() => void>());
  const subscribeTocScroll = useCallback((fn: () => void) => { tocScrollListeners.current.add(fn); return () => { tocScrollListeners.current.delete(fn); }; }, []);

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    fetch(assetUrl(`/public/pages/${encodeURIComponent(pageId)}`))
      .then(async (res) => {
        if (cancelled) return;
        // A server failure says nothing about whether the page exists.
        if (isServerFault(res)) { setState({ status: "unavailable" }); return; }
        if (!res.ok) { setState({ status: "notfound" }); return; }
        const payload = await res.json();
        setState({ status: "ok", page: payload });
        onSpace?.(payload?.space ?? null);
      })
      .catch(() => { if (!cancelled) setState({ status: "unavailable" }); });
    return () => { cancelled = true; };
  }, [pageId, reloadKey]);

  // Render with the member read engine (loaded lazily) so macros match the real page. Resolvers go
  // through the /public/* routes. The theme is a dep so diagrams re-render on a light/dark switch.
  const { theme: publicTheme } = useTheme();
  // Mount after the workspace's extension switches load.
  const extSettled = useExtensionStateSettled();
  useEffect(() => {
    if (state.status !== "ok" || !bodyEl || !extSettled) return;
    setHeadings([]);
    setActiveFrom(null);
    setVisibleFroms([]);
    let cancelled = false;
    let dispose = () => {};
    void Promise.all([import("../editor/editor-livepreview"), import("../editor/toc-wiring"), import("../editor/resolver-set")]).then(([{ mountPublishedView }, { wireToc }, { makeResolverSet }]) => {
      if (cancelled || !bodyEl) return;
      const view = mountPublishedView(bodyEl, state.page!.content, makeResolverSet({ kind: "public", pageId }));
      const unwire = wireToc(view, {
        onHeadings: setHeadings,
        onActiveHeading: setActiveFrom,
        onVisibleHeadings: setVisibleFroms,
        onScrollActivity: () => tocScrollListeners.current.forEach((fn) => fn()),
        tocJumpRef,
      });
      dispose = () => { unwire(); view.destroy(); };
    });
    return () => { cancelled = true; dispose(); if (bodyEl) bodyEl.replaceChildren(); };
  }, [state, bodyEl, pageId, publicTheme, extSettled]);

  useEffect(() => {
    if (state.status !== "ok" || !state.page!.noindex) return;
    const meta = document.createElement("meta");
    meta.name = "robots";
    meta.content = "noindex";
    document.head.appendChild(meta);
    return () => meta.remove();
  }, [state]);

  // Keep --wks-band-h current on the non-scrolling wrapper, so TOC jumps and the rail clear the band.
  useEffect(() => {
    if (!outerEl || !bandEl) return;
    const publish = () => outerEl.style.setProperty("--wks-band-h", `${bandEl.offsetHeight}px`);
    publish();
    const ro = new ResizeObserver(publish);
    ro.observe(bandEl);
    return () => ro.disconnect();
  }, [outerEl, bandEl, state]);

  if (state.status === "loading") return <ShellLoading />;
  if (state.status === "unavailable") {
    return (
      <div data-testid="public-unavailable" style={{ padding: 24, fontFamily: "var(--font-body, sans-serif)" }}>
        <p style={{ margin: 0 }}>{t("publicPage.unavailable")}</p>
        <Button variant="primary" className="mt-3" data-testid="public-unavailable-retry"
          onClick={() => { setState({ status: "loading" }); setReloadKey((k) => k + 1); }}>
          {t("publicPage.unavailableRetry")}
        </Button>
      </div>
    );
  }
  if (state.status === "notfound") {
    return <NotFoundState data-testid="public-not-found" message={t("publicPage.notFound")} />;
  }
  const page = state.page!;
  return (
    // Non-scrolling wrapper. The scroller is inside, so the TOC rail stays fixed.
    <div ref={setOuterEl} className="wks-public relative h-full" style={{ fontFamily: "var(--font-body, sans-serif)" }}>
      {/* The CM read view owns the scrolling, as on the member surface. */}
      <div className="relative h-full" style={{ minHeight: 0 }}>
        <div ref={setBandEl} data-testid="public-band" className="pointer-events-none absolute inset-x-0 top-0 z-20 pb-6">
          <BandFade />
          <div className="pointer-events-auto relative mx-auto flex w-full max-w-[740px] items-center gap-3 px-6 pt-6" data-testid="public-title">
            <PageIconControl icon={extractFrontmatterIcon(page.content)} />
            <div className="min-w-0 flex-1">
              <PageTitle title={page.title} />
            </div>
            <div className="shrink-0">
              <PublicCopyButton pageId={page.id} info={page.copy} />
            </div>
            {onOpenPage && (
              <button type="button" data-testid="public-similar-toggle" aria-pressed={similarOpen} aria-label={t("related.similar")}
                data-tip={t("related.similar")} onClick={() => setSimilarOpen((o) => !o)}
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-fg-dim hover:bg-panel-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
                <Sparkles size={16} aria-hidden />
              </button>
            )}
            <div className="shrink-0">
              <PageStatus canEdit={false} editing={false} onEdit={() => {}} onDone={() => {}} tocOpen={tocToggle.pressed} onToggleToc={tocPhone ? undefined : tocToggle.toggle} />
            </div>
          </div>
        </div>
        {/* `data-pane="preview"` gives the member reading column (tokens.css). */}
        <div ref={setBodyEl} data-testid="public-body" data-pane="preview" className="h-full" />
        <PrintSurface md={page.content} title={page.title} />
      </div>
      {similarOpen && onOpenPage && (
        <div className="absolute inset-y-0 right-0 z-30 flex">
          <SimilarPagesPanel query={similar} onOpen={(id) => { setSimilarOpen(false); onOpenPage(id); }} onClose={() => setSimilarOpen(false)} />
        </div>
      )}
      <TocChrome
        headings={headings}
        activeFrom={activeFrom}
        visibleFroms={visibleFroms}
        depth={3}
        onJump={(f) => { tocJump(f); const h = headings.find((x) => x.from === f); if (h) replaceHashWith(h.slug); }}
        subscribeScroll={subscribeTocScroll}
        isWide={isWide}
        tocOn={tocOn}
        phone={tocPhone}
        sheetOpen={tocToggle.sheetOpen}
        onSheetOpenChange={tocToggle.setSheetOpen}
        railLeft="calc(50% + 368px)"
        railTop="calc(var(--wks-band-h, 5.5rem) + 2.75rem)"
      />
      {/* On a phone the band scrolls away, so the contents button floats within thumb reach. */}
      {tocPhone && headings.length > 0 && (
        <button type="button" data-testid="toc-toggle" aria-pressed={tocToggle.pressed} aria-label={t("toc.toggle")}
          onClick={tocToggle.toggle}
          className="fixed bottom-4 right-4 z-30 inline-flex size-11 items-center justify-center rounded-full border border-border bg-panel text-foreground shadow-lg focus-visible:outline-2 focus-visible:outline-ring">
          <List size={18} aria-hidden />
        </button>
      )}
    </div>
  );
}

// Minimal public header. White-labelling hides only the product's branding.
function PublicHeader({ space }: { space?: PublicSpaceContext | null }) {
  const branding = useBranding();
  const b = branding.data;
  return (
    <header className="flex h-10 flex-none items-center gap-2 border-b border-border bg-panel px-4" data-testid="public-header">
      <TenantBrand logoUrl={b?.logoUrl} name={b?.displayName} productName={b?.productName} logoTestId="public-brand-logo" nameTestId="public-brand" />
      {space && (
        <span className="flex min-w-0 items-center gap-1.5" data-testid="public-space-context">
          {space.iconImageUrl ? (
            <img className="h-[18px] w-[18px] flex-none rounded object-cover" src={assetUrl(space.iconImageUrl)} alt="" data-testid="public-space-icon" />
          ) : (
            <Avatar name={space.name} seed={space.name} size={18} data-testid="public-space-icon" />
          )}
          <span className="min-w-0 truncate text-[13px] font-medium">{space.name}</span>
        </span>
      )}
      <div className="flex-1" />
      <PoweredByBadge />
      <LanguageToggle />
      <ThemeToggle />
    </header>
  );
}

function PublicPageRoute() {
  const { pageId } = useParams<{ pageId: string }>();
  const [space, setSpace] = useState<PublicSpaceContext | null>(null);
  const navigate = useNavigate();
  if (!pageId) return <div data-testid="public-not-found" style={{ padding: 24 }} />;
  return (
    <div className="flex h-dvh flex-col">
      <PublicHeader space={space} />
      <div className="relative min-h-0 flex-1">
        <PublicPageContent pageId={pageId} onSpace={setSpace} onOpenPage={(id) => navigate(`/pub/${id}`)} />
      </div>
    </div>
  );
}

// Anonymous reader for a public space: the app shell with a read-only page tree. Only /public/*
// endpoints are used, so there is no login redirect, and a non-public space is a 404. The tree loads
// branch by branch, like the member tree.
interface PublicBranch { pages: { id: string; title: string; hasChildren?: boolean }[]; nextCursor: string | null; home?: { id: string; title: string } | null }

function usePublicLazyTree(spaceId: string | undefined) {
  const qc = useQueryClient();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const key = (parent: string | null) => ["public-tree", spaceId, parent ?? "root"];

  const root = useQuery({
    queryKey: key(null),
    enabled: !!spaceId,
    retry: 1,
    queryFn: async (): Promise<PublicBranch> => {
      const res = await fetch(assetUrl(`/public/spaces/${encodeURIComponent(spaceId!)}/pages/branch`));
      if (!res.ok) throw new HttpStatusError(res.status); // loadVerdict reads the status
      return (await res.json()) as PublicBranch;
    },
  });
  const branches = useQueries({
    queries: [...expanded].map((parent) => ({
      queryKey: key(parent),
      enabled: !!spaceId,
      staleTime: 30_000,
      queryFn: async (): Promise<PublicBranch> => {
        const res = await fetch(assetUrl(`/public/spaces/${encodeURIComponent(spaceId!)}/pages/branch?parent=${encodeURIComponent(parent)}`));
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as PublicBranch;
      },
    })),
  });
  const byParent = useMemo(() => {
    const m = new Map<string | null, PublicBranch>();
    if (root.data) m.set(null, root.data);
    [...expanded].forEach((parent, i) => { const d = branches[i]?.data; if (d) m.set(parent, d); });
    return m;
  }, [root.data, expanded, branches]);
  const loadMore = useCallback(async (parent: string | null) => {
    const have = qc.getQueryData<PublicBranch>(key(parent));
    if (!have?.nextCursor || !spaceId) return;
    const qs = new URLSearchParams();
    if (parent) qs.set("parent", parent);
    qs.set("cursor", have.nextCursor);
    const res = await fetch(assetUrl(`/public/spaces/${encodeURIComponent(spaceId)}/pages/branch?${qs}`));
    if (!res.ok) return;
    const next = (await res.json()) as PublicBranch & { restarted?: boolean };
    qc.setQueryData<PublicBranch>(key(parent), next.restarted ? next : { ...next, pages: [...have.pages, ...next.pages], home: have.home });
  }, [spaceId, qc]);
  return {
    root, byParent,
    expand: (id: string) => setExpanded((s) => (s.has(id) ? s : new Set([...s, id]))),
    collapse: (id: string) => setExpanded((s) => { const n = new Set(s); n.delete(id); return n; }),
    loadMore,
  };
}

function toPublicLazyNodes(byParent: ReadonlyMap<string | null, PublicBranch>): PageTreeNode[] {
  const node = (p: { id: string; title: string; hasChildren?: boolean }): PageTreeNode => ({
    id: `page:${p.id}`, name: p.title, pageId: p.id, spaceId: "",
    published: true, unpublished: false, private: false, taskDone: 0, taskTotal: 0,
    children: childrenOf(p),
  });
  // An unloaded placeholder child makes the row show a chevron.
  const childrenOf = (p: { id: string; hasChildren?: boolean }): PageTreeNode[] => {
    const b = byParent.get(p.id);
    if (!b) {
      if (!p.hasChildren) return [];
      return [{ id: `unloaded:${p.id}`, name: "", pageId: "", spaceId: "", published: true, unpublished: false, private: false, taskDone: 0, taskTotal: 0, children: [] }];
    }
    return assemble(b, p.id);
  };
  const assemble = (b: PublicBranch, parent: string | null): PageTreeNode[] => {
    const rows = b.pages.map(node);
    if (b.nextCursor) rows.push({ id: `more:${parent ?? "root"}:${b.nextCursor}`, name: "", pageId: "", spaceId: "", published: true, unpublished: false, private: false, taskDone: 0, taskTotal: 0, children: [] });
    return rows;
  };
  const root = byParent.get(null);
  return root ? assemble(root, null) : [];
}
function PublicSpaceSidebar({ tree, home, openId, onOpen }: { tree: ReturnType<typeof usePublicLazyTree>; home: { id: string; title: string } | null; openId: string | null; onOpen: (id: string) => void }) {
  const { t } = useTranslation();
  const treeNodes = useMemo(() => toPublicLazyNodes(tree.byParent), [tree.byParent]);
  // The member tree component, read-only (no canEdit).
  return (
    <div className="relative flex h-full min-w-0 flex-col overflow-hidden text-[length:var(--text-ui)]" data-testid="sidebar">
      {/* home.title is the space name. */}
      {home && (
        <div className="flex items-center gap-1.5 border-b border-border px-2 py-1.5 font-semibold text-foreground" data-testid="public-space-heading">
          <span className="truncate">{home.title}</span>
        </div>
      )}
      {/* The home is a fixed entry, so the tree excludes it. */}
      {home && (
        <div className="border-b border-border px-1 py-1">
          <button
            type="button"
            className={`flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-left transition-colors duration-[120ms] ${openId === home.id ? "bg-[color-mix(in_srgb,var(--accent)_12%,var(--panel-3))] font-medium" : "hover:bg-panel-2"}`}
            data-testid="public-home-entry"
            onClick={() => onOpen(home.id)}
          >
            <Home size={14} className="flex-none text-fg-dim" />
            <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">{t("sidebar.home")}</span>
          </button>
        </div>
      )}
      <PageTree nodes={treeNodes} selectedId={openId} onOpen={onOpen}
        onToggleBranch={(id, open) => (open ? tree.expand(id) : tree.collapse(id))}
        onLoadMore={(parentId) => tree.loadMore(parentId)} />
    </div>
  );
}
function PublicPoweredBy() {
  return <PoweredByBadge />;
}

function PublicSpaceRoute() {
  const { t } = useTranslation();
  const { spaceId } = useParams<{ spaceId: string }>();
  // The root branch also carries `home`.
  const lazy = usePublicLazyTree(spaceId);
  const home = lazy.root.data?.home ?? null;
  const [openId, setOpenId] = useState<string | null>(null);
  useEffect(() => {
    if (openId || !lazy.root.data) return;
    setOpenId(home?.id ?? lazy.root.data.pages[0]?.id ?? null); // open the home by default
  }, [openId, home, lazy.root.data]);

  // A server failure must not make a shared space link look dead.
  const treeVerdict = loadVerdict(lazy.root.isError, lazy.root.error);
  if (treeVerdict === "unavailable") {
    return (
      <AppShell>
        <div data-testid="public-space-unavailable" style={{ padding: 24 }}>
          <p style={{ margin: 0 }}>{t("publicPage.unavailable")}</p>
          <Button variant="primary" className="mt-3" data-testid="public-space-retry" onClick={() => { void lazy.root.refetch(); }}>
            {t("publicPage.unavailableRetry")}
          </Button>
        </div>
      </AppShell>
    );
  }
  if (treeVerdict === "notfound") return <AppShell><NotFoundState data-testid="public-space-not-found" message={t("publicPage.notFound")} /></AppShell>;
  return (
    <AppShell sidebar={<PublicSpaceSidebar tree={lazy} home={home} openId={openId} onOpen={setOpenId} />} headerExtra={<PublicPoweredBy />}>
      {openId ? (
        <PublicPageContent key={openId} pageId={openId} onOpenPage={setOpenId} />
      ) : (
        <div className="flex h-full items-center justify-center p-8 text-fg-dim" data-testid="public-space-empty">
          {lazy.root.data == null ? "" : t("share.spacePickPrompt")}
        </div>
      )}
    </AppShell>
  );
}

// Space root route: renders the home page through PageRoute, or an empty state with a "write the
// homepage" button for editors.
export function SpaceHomeRoute() {
  const { t } = useTranslation();
  const { spaceId } = useParams<{ spaceId: string }>();
  const { status, logout, token, retryAuth } = useSession();
  const spaceState = useResolvedSpaceState(spaceId, status === "authed");
  const spaceResolved = spaceState.data;
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const navigate = useNavigate();
  const { setActiveSpaceId } = useActiveSpace();
  // null means gone or not visible, and undefined means in flight or failed.
  const space = spaceResolved ?? undefined;
  // A space without a home opens no page, so sync the sidebar from the resolved space here.
  useEffect(() => { if (space?.id) setActiveSpaceId(space.id); }, [space?.id, setActiveSpaceId]);
  if (status === "loading") return <AppShell><FullPageLoader /></AppShell>;
  if (status === "unavailable") return <AppShell><LoadFailed testId="session-unavailable" variant="page" onRetry={retryAuth} /></AppShell>;
  if (status === "anon") return <SetupGate><LoginScreen /></SetupGate>;
  // A failed resolve also yields undefined, which would otherwise render a blank screen.
  if (spaceState.isError) {
    return (
      <AppShell sidebar={<Sidebar />} search={<SearchBox />} onLogout={logout}>
        <LoadFailed testId="space-home-failed" variant="page" onRetry={() => { void spaceState.refetch(); }} />
      </AppShell>
    );
  }
  if (spaceResolved === null) {
    return (
      <AppShell sidebar={<Sidebar />} search={<SearchBox />} onLogout={logout}>
        <NotFoundState data-testid="page-not-found" message={t("page.notFound")} homeLabel={t("nav.home")} />
      </AppShell>
    );
  }
  // Pass the space name down so the band has it on the first frame.
  if (space?.homePageId) return <PageRoute pageIdOverride={space.homePageId} homeSpaceName={space.name} />;
  const canEdit = space?.capability === "edit" || space?.capability === "manage";
  const createHome = () => {
    if (!spaceId || creating) return;
    setCreating(true);
    void apiFetch<{ id: string }>(`/spaces/${encodeURIComponent(spaceId)}/home`, token, { method: "POST" })
      .then(async (r) => {
        // Invalidate every Space cache: this screen reads the home pointer via ["spaces-resolve", ...],
        // which invalidating ["spaces"] alone would miss.
        invalidateSpaces(qc);
        // The new home is an unpublished draft, so open it in the editor.
        if (r?.id) navigate(`/spaces/${spaceId}?edit=1`, { replace: true });
      })
      .catch(problemToast(t))
      .finally(() => setCreating(false));
  };
  return (
    <AppShell sidebar={<Sidebar />} search={<SearchBox />} onLogout={logout}>
      <div className="flex h-full flex-col items-center justify-center gap-4 p-8" data-testid="space-home-empty">
        <h1 className="text-2xl font-semibold">{space ? t("spaceHome.title", { name: space.name }) : ""}</h1>
        {canEdit && (
          <Button variant="primary" data-testid="space-home-create" disabled={creating} onClick={createHome}>
            {t("spaceHome.writeButton")}
          </Button>
        )}
      </div>
    </AppShell>
  );
}

/**
 * Where "/" goes: the last visited page, else the first visible space (and its home page if readable).
 * A member with no space sees an empty state instead of a redirect loop.
 */
export function HomeLanding() {
  const { tenantId, sub } = useSession();
  // The stored id is only a hint. A page since trashed or unshared 404s and falls back, so ask now: the
  // cached answer may be from before.
  const [lastId] = useState(() => readLastPage(tenantId, sub));
  const last = usePage(lastId ?? "", { refetchOnMount: "always" });
  const lastFailed = !!lastId && last.isError;
  useEffect(() => {
    // Only a 404 forgets the hint. A transient failure keeps it.
    if (lastFailed && (last.error as { status?: number } | null)?.status === 404) forgetLastPage(tenantId, sub, lastId!);
  }, [lastFailed, last.error, tenantId, sub, lastId]);
  if (lastId && !last.isFetchedAfterMount) return <AppShell><FullPageLoader /></AppShell>;
  if (lastId && !lastFailed && last.data?.id) return <AppShell><Navigate to={`/p/${last.data.id}`} replace /></AppShell>;
  return <FirstSpaceLanding />;
}

function FirstSpaceLanding() {
  const { t } = useTranslation();
  const { logout } = useSession();
  const spaces = useSpacesPage();
  if (spaces.isPending) return <AppShell><FullPageLoader /></AppShell>;
  // A failed fetch is not zero spaces.
  if (spaces.isError) return <AppShell><LoadFailed testId="home-spaces-failed" variant="page" onRetry={() => { void spaces.refetch(); }} /></AppShell>;
  const first = (spaces.data?.spaces ?? [])[0];
  // Wrapped in AppShell so the header does not unmount for a frame during the redirect.
  if (first?.homePageId) return <AppShell><Navigate to={`/p/${first.homePageId}`} replace /></AppShell>;
  if (first) return <AppShell><Navigate to={`/spaces/${first.id}`} replace /></AppShell>;
  // Keep the member chrome so settings and sign-out stay reachable.
  return (
    <AppShell sidebar={<Sidebar />} search={<SearchBox />} onLogout={logout}>
      <HomeEmpty />
    </AppShell>
  );
}

// Signed-out visitors get the sign-in screen instead of member empty states rendered over 401s.
// In development `VITE_DEV_TOKEN` skips this. Set `VITE_DEV_TOKEN_DISABLE=1` to see it.
export function RequireMember({ children }: { children: React.ReactNode }) {
  const { status, canonicalOrigin, retryAuth } = useSession();
  const { t } = useTranslation();
  // Move a member on a non-canonical host before any member screen mounts, so no collab state is
  // lost. The loader stays up while the reachability probe runs.
  const [staying, setStaying] = useState(false);
  useEffect(() => {
    if (status !== "authed") return;
    let live = true;
    void decideMemberMove(canonicalOrigin).then((moving) => { if (live && !moving) setStaying(true); });
    return () => { live = false; };
  }, [status, canonicalOrigin]);
  if (status === "loading") return <AppShell><FullPageLoader /></AppShell>;
  if (status === "unavailable") return <AppShell><LoadFailed testId="session-unavailable" variant="page" onRetry={retryAuth} /></AppShell>;
  if (status === "anon") return <SetupGate><LoginScreen /></SetupGate>;
  if (!staying && memberMoveUndecided(canonicalOrigin)) return <AppShell><FullPageLoader /></AppShell>;
  return <>{children}</>;
}

// Routes a signed-out visitor may reach, and why. Every other route must be wrapped in RequireMember.
export const ANONYMOUS_ROUTES: Readonly<Record<string, string>> = {
  "/pub/space/:spaceId": "the public space surface, whose audience is anonymous",
  "/pub/:pageId": "the public page surface, same audience",
  "/share/:linkId": "a share link mints a guest session; the guest never has an account",
  "/invite": "the invitation carries its own token and is read before signing in",
  "/reset-password": "a reset link works without a session, which is the point",
  "/login": "the sign-in page",
  "/login/recovery": "emergency administrator sign-in",
  "/setup": "the first-run setup runs before anybody exists to sign in",
  "*": "the catch-all redirects to /, which is guarded",
};

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/p/:pageId" element={<RequireMember><PageRoute /></RequireMember>} />
      <Route path="/spaces/:spaceId" element={<RequireMember><SpaceHomeRoute /></RequireMember>} /> {/* the space root */}
      <Route path="/pub/space/:spaceId" element={<PublicSpaceRoute />} />
      <Route path="/pub/:pageId" element={<PublicPageRoute />} />
      <Route path="/copy-public" element={<RequireMember><CopyPublicRoute /></RequireMember>} /> {/* copy a web-published page */}
      <Route path="/share/:linkId" element={<ShareRoute />} />
      <Route path="/invite" element={<InviteRoute />} />
      <Route path="/reset-password" element={<ResetPasswordRoute />} />
      {/* Lazy chunks can fail to load after a release retires their hash, so the error boundary sits
          outside Suspense to catch the rejected import. */}
      <Route path="/templates" element={<RequireMember><ErrorBoundary testId="templates-error-boundary"><Suspense fallback={<LazyFallback />}><TemplatesRoute /></Suspense></ErrorBoundary></RequireMember>} />
      <Route path="/changes" element={<RequireMember><ErrorBoundary testId="changes-error-boundary"><Suspense fallback={<LazyFallback />}><RecentChangesRoute /></Suspense></ErrorBoundary></RequireMember>} />
      <Route path="/review-queue" element={<RequireMember><ErrorBoundary testId="review-queue-error-boundary"><Suspense fallback={<LazyFallback />}><ReviewQueueRoute /></Suspense></ErrorBoundary></RequireMember>} />
      <Route path="/members/:memberId" element={<RequireMember><ErrorBoundary testId="member-card-error-boundary"><Suspense fallback={<LazyFallback />}><MemberCardRoute /></Suspense></ErrorBoundary></RequireMember>} /> {/* a body mention's target */}
      <Route path="/watches" element={<RequireMember><ErrorBoundary testId="watches-error-boundary"><Suspense fallback={<LazyFallback />}><WatchListRoute /></Suspense></ErrorBoundary></RequireMember>} /> {/* the bell's watch list */}
      <Route path="/admin/*" element={<RequireMember><ErrorBoundary testId="admin-error-boundary"><Suspense fallback={<LazyFallback />}><AdminRoot /></Suspense></ErrorBoundary></RequireMember>} />
      <Route path="/settings/account/*" element={<RequireMember><ErrorBoundary testId="account-error-boundary"><Suspense fallback={<LazyFallback />}><AccountRoot /></Suspense></ErrorBoundary></RequireMember>} />
      <Route path="/spaces/:spaceId/topics" element={<RequireMember><ErrorBoundary testId="space-topics-error-boundary"><Suspense fallback={<LazyFallback />}><SpaceTopicsRoute /></Suspense></ErrorBoundary></RequireMember>} />
      <Route path="/spaces/:spaceId/settings/*" element={<RequireMember><ErrorBoundary testId="space-settings-error-boundary"><Suspense fallback={<LazyFallback />}><SpaceSettingsRoot /></Suspense></ErrorBoundary></RequireMember>} />
      {/* Back-compat: the old members URL now lives under the admin console. */}
      <Route path="/settings/members" element={<RequireMember><Navigate to="/admin/members" replace /></RequireMember>} />
      {/* A dedicated route keeps ?error=<kind> from the auth callback, which the catch-all would drop. */}
      <Route path="/login" element={<LoginRoute />} />
      {/* First-run setup, which redirects to / once done. */}
      <Route path="/setup" element={<SetupScreen />} />
      {/* Recovery sign-in, reachable by address only. */}
      <Route path="/login/recovery" element={<RecoveryScreen />} />
      <Route path="/" element={<RequireMember><HomeLanding /></RequireMember>} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
