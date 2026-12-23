import { useEffect, useState, type ReactNode } from "react";
import { Pencil, Share2, MessageSquare, History, Download, Printer, SquareTerminal, Paperclip, Trash2, Copy, Eye, EyeOff, Code, Zap, List, FileStack, BarChart3, Link as LinkIcon, Sparkles, Loader2, FileOutput, MonitorCog, Check, Send, Lock, UserX } from "lucide-react";
import { useWatchState, useToggleWatch } from "../notifications/useNotifications";
import { useTranslation } from "react-i18next";
import { RadioGroup } from "../ui/RadioGroup";
import { ToggleButton } from "../ui/ToggleButton";
import { Badge } from "../ui/Badge";
import { OverflowMenu, type OverflowItem, type OverflowLeaf } from "../ui/OverflowMenu";
import { useDirty, type DirtySignal } from "../editor/dirtySignal";
import { problemToast } from "../data/problem-message";
import { ACTION_ICONS } from "../components/ui/action-icons";

// The edit display modes, in Ctrl+Alt+E cycle order. WYSIWYG is a personal setting layered on Live,
// so it has no slot here. The segment shows text labels, since two icons alone are hard to learn.
const DISPLAY_MODES = [
  { mode: "live" as const, Icon: Zap, labelKey: "page.modeLive" },
  { mode: "source" as const, Icon: Code, labelKey: "page.modeSource" },
];
type DisplayMode = (typeof DISPLAY_MODES)[number]["mode"];

// Page actions for the page header (PageHeaderBar.tsx). This file decides where each control is drawn.
export interface PageControlsProps {
  canEdit: boolean;
  // The page's capability is still loading. The edit slot shows an inert placeholder so it neither
  // flickers on navigation nor offers editing on a page that may turn out view-only.
  capabilityPending?: boolean;
  editing: boolean;
  onEdit: () => void;
  onDone: () => void;
  // Enables the watch toggle in the ⋯ menu. Undefined on scratch/preview surfaces.
  pageId?: string;
  // The page's space, for the space-scope watch item (server-gated).
  spaceId?: string;
  publishState?: "draft" | "unpublished" | null;
  canPublish?: boolean;
  onPublish?: () => void;
  publishing?: boolean;
  vim?: boolean;
  onToggleVim?: () => void;
  // Editor display mode (edit only). The segment selects directly, and Ctrl+Alt+E cycles.
  displayMode?: DisplayMode;
  onCycleDisplayMode?: () => void;
  onSetDisplayMode?: (m: DisplayMode) => void;
  // Per-user chrome visibility (member setting, while guests get the full chrome).
  // showVimToggle=false hides the vim button only (Ctrl+Alt+V still works).
  showVimToggle?: boolean;
  // On (pointer: coarse) vim is forced off because soft keyboards break under it. The toggle stays
  // visible but disabled with a tooltip, and the stored preference is kept.
  vimForcedOff?: boolean;
  onShare?: () => void;
  // Restrictions (deny) and freeze live here instead of in the share dialog. Set only for a viewer
  // who manages the page. The server re-checks and refuses regardless.
  onRestrict?: () => void;
  onFreeze?: () => void;
  commentsOpen?: boolean;
  onToggleComments?: () => void;
  openComments?: number;
  tocOpen?: boolean; // table-of-contents rail toggle
  onToggleToc?: () => void;
  historyOpen?: boolean;
  onHistory?: () => void;
  onAttachments?: () => void;
  onExport?: () => void;
  // True while that export's fetch is in flight, which disables the item and shows a spinner.
  exporting?: boolean;
  onExportHtml?: () => void; // server-rendered, sanitized HTML export
  exportingHtml?: boolean;
  onPrint?: () => void;
  printing?: boolean;
  // Move the page to the trash. Set only when the user may manage the page, and the server re-checks.
  onDelete?: () => void;
  // Permanent deletion. Offered only when the space has no trash (`direct_only`).
  onDeleteForever?: () => void;
  onDuplicate?: () => void; // create a new page seeded from this one (template)
  duplicating?: boolean; // the create-page mutation's isPending
  onSaveTemplate?: () => void; // save this page's published content as a reusable template
  onRelated?: () => void; // open the "Related" right-rail panel
  onAnalytics?: () => void; // open the page-analytics right panel (manager-only)
  // The built-in assistant's own right-panel. Set only when AI is available.
  onAssistant?: () => void;
  dirtySignal?: DirtySignal;
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setMatches(m.matches);
    m.addEventListener("change", on);
    setMatches(m.matches);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return matches;
}

// One header control: ghost by default, `primary` for the main action, `pressed` for an open panel.
// Uses `aria-disabled` and a click guard. A `disabled` control fires no pointerover, so its
// `data-tip` tooltip would never show.
const HB = "relative inline-flex h-8 flex-none [@media(pointer:coarse)]:h-11 items-center justify-center gap-1.5 rounded-md text-sm leading-none whitespace-nowrap transition-colors duration-[120ms] ease-[cubic-bezier(0.2,0,0,1)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring aria-disabled:cursor-default aria-disabled:opacity-50";
const HB_GHOST = "text-fg-dim hover:bg-panel-2 hover:text-foreground";
const HB_PRESSED = "bg-panel-2 text-foreground";
const HB_PRIMARY = "bg-primary px-3 font-semibold text-primary-foreground hover:bg-[color-mix(in_srgb,var(--accent)_88%,black)]";
const HB_DEFAULT = "border border-border bg-[var(--button-bg)] px-3 text-foreground hover:bg-[var(--button-bg-hover)]";

export function HeaderButton({ label, icon, text, onClick, testId, variant = "ghost", disabled, pressed, badge }: {
  label: string; icon?: ReactNode; text?: string; onClick?: () => void; testId: string;
  variant?: "ghost" | "primary" | "default"; disabled?: boolean; pressed?: boolean; badge?: ReactNode;
}) {
  const look = variant === "primary" ? HB_PRIMARY : variant === "default" ? HB_DEFAULT : `${text ? "px-2" : "w-8 [@media(pointer:coarse)]:w-11"} ${pressed ? HB_PRESSED : HB_GHOST}`;
  return (
    <button type="button" data-tip={text && text === label ? undefined : label} aria-label={text && text === label ? undefined : label} aria-pressed={pressed} data-testid={testId}
      data-active={pressed || undefined} aria-disabled={disabled || undefined} onClick={() => { if (!disabled) onClick?.(); }}
      className={`${HB} ${look}`}>
      {icon}
      {text && <span>{text}</span>}
      {badge}
    </button>
  );
}

// The page watch state, resolved by the caller so `overflowItems` can stay hook-free. Only page scope
// is offered here. Existing subtree/space watches still work and are listed on /watches.
export interface WatchItem { watching: boolean; toggle: () => void; disabled: boolean }
export interface WatchItems { page: WatchItem }

// Menu groups, in order (separated):
//   header  only when the header is folded: the controls the wide header shows as buttons.
//   keep    watch, duplicate, save as template.
//   output  the Export submenu (Markdown / HTML / Print·PDF).
//   panels  attachments, page info, AI.
//   access  restrict access, freeze.
//   danger  move to trash, last so it is not hit by accident.
export interface OverflowOptions { folded?: boolean }

// A plain builder with no hooks, exported for tests.
export function overflowItems(p: PageControlsProps, t: (k: string, o?: Record<string, unknown>) => string, watch?: WatchItems, opts: OverflowOptions = {}): OverflowItem[] {
  const items: OverflowItem[] = [];
  if (opts.folded) {
    const g = "header";
    if (p.editing) items.push({ value: "done", label: t("page.done"), icon: <Check size={14} />, testId: "view-toggle", group: g });
    if (p.onToggleComments) items.push({ value: "comments", label: p.openComments ? t("page.commentsCount", { count: p.openComments }) : t("page.comments"), icon: <MessageSquare size={14} />, testId: "comments-toggle", group: g });
    if (p.onHistory) items.push({ value: "history", label: t("page.history"), icon: <History size={14} />, testId: "history-toggle", group: g });
    if (p.onShare) items.push({ value: "share", label: t("page.share"), icon: <Share2 size={14} />, testId: "share-page", group: g });
    if (p.editing && p.onToggleVim && p.showVimToggle !== false) {
      items.push({ value: "vim", label: t("page.vimMode"), icon: <SquareTerminal size={14} />, testId: "vim-toggle", group: g, checked: !!p.vim, disabled: p.vimForcedOff, hint: p.vimForcedOff ? t("page.vimTouchDisabled") : undefined });
    }
    // A submenu to pick a mode directly.
    if (p.editing && p.onSetDisplayMode) {
      const cur = p.displayMode ?? "live";
      const curLabel = t(DISPLAY_MODES.find((m) => m.mode === cur)?.labelKey ?? "page.modeLive");
      items.push({
        value: "displaymode", label: `${t("page.displayMode")}: ${curLabel}`, icon: <MonitorCog size={14} />, testId: "displaymode-menu", group: g,
        children: DISPLAY_MODES.map(({ mode, Icon, labelKey }): OverflowLeaf => ({
          value: `mode:${mode}`, label: t(labelKey), icon: <Icon size={14} />, testId: `displaymode-item-${mode}`, checked: cur === mode,
        })),
      });
    }
  }
  // Watch toggle (view mode, members, real pages). The icon matches the action in the label.
  if (!p.editing && p.pageId && watch) {
    items.push({ value: "watch", label: watch.page.watching ? t("watch.unwatch") : t("watch.watch"), icon: watch.page.watching ? <EyeOff size={14} /> : <Eye size={14} />, testId: "watch-toggle", checked: watch.page.watching, disabled: watch.page.disabled, group: "keep" });
  }
  if (p.onDuplicate) items.push({ value: "duplicate", label: t("page.duplicatePage"), icon: p.duplicating ? <Loader2 size={14} className="animate-spin" /> : <Copy size={14} />, testId: "duplicate-page", disabled: p.duplicating, group: "keep" });
  // Templates snapshot the published version, so a draft shows the item disabled with a hint.
  if (p.onSaveTemplate) items.push({ value: "save-template", label: t("template.saveAsTemplate"), icon: <FileStack size={14} />, testId: "save-template-open", disabled: p.publishState === "draft", hint: p.publishState === "draft" ? t("template.needsPublish") : undefined, group: "keep" });
  // Each export child tracks its own fetch. HTML export and print use the same server-rendered document.
  const exportChildren: OverflowLeaf[] = [];
  if (p.onExport) exportChildren.push({ value: "export", label: t("page.export"), icon: p.exporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />, testId: "export-page", disabled: p.exporting });
  if (p.onExportHtml) exportChildren.push({ value: "export-html", label: t("page.exportHtml"), icon: p.exportingHtml ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />, testId: "export-page-html", disabled: p.exportingHtml });
  if (p.onPrint) exportChildren.push({ value: "print", label: t("page.print"), icon: p.printing ? <Loader2 size={14} className="animate-spin" /> : <Printer size={14} />, testId: "print-page", disabled: p.printing });
  if (exportChildren.length) items.push({ value: "output", label: t("page.output"), icon: <FileOutput size={14} />, testId: "export-menu", group: "output", children: exportChildren });
  if (p.onAttachments) items.push({ value: "attachments", label: t("page.attachments"), icon: <Paperclip size={14} />, testId: "attachments-toggle", group: "panels" });
  if (p.onRelated) items.push({ value: "related", label: t("related.title"), icon: <LinkIcon size={14} />, testId: "related-toggle", group: "panels" });
  if (p.onAnalytics) items.push({ value: "analytics", label: t("pageAnalytics.title"), icon: <BarChart3 size={14} />, testId: "analytics-toggle", group: "panels" });
  if (p.onAssistant) items.push({ value: "assistant", label: t("assistant.title"), icon: <Sparkles size={14} />, testId: "assistant-toggle", group: "panels" });
  if (p.onRestrict) items.push({ value: "restrict", label: t("pageAccess.restrictMenu"), icon: <UserX size={14} />, testId: "restrict-page", group: "access" });
  if (p.onFreeze) items.push({ value: "freeze", label: t("pageAccess.freezeMenu"), icon: <Lock size={14} />, testId: "freeze-page", group: "access" });
  if (p.onDelete) items.push({ value: "delete", label: t("page.delete"), icon: <Trash2 size={14} />, testId: "delete-page", danger: true, group: "danger" });
  if (p.onDeleteForever) items.push({ value: "deleteForever", label: t("page.deleteForever"), icon: <Trash2 size={14} />, testId: "delete-page-forever", danger: true, group: "danger" });
  return items;
}

/**
 * Which delete entry the page menu shows for a space's delete mode: trash normally, permanent deletion
 * only for `direct_only`. Never both.
 */
export function pageDeleteEntries(deleteMode: "trash_only" | "both" | "direct_only" | string): { trash: boolean; forever: boolean } {
  return deleteMode === "direct_only" ? { trash: false, forever: true } : { trash: true, forever: false };
}

/** Every leaf of a possibly nested item list, used by tests and "is X offered" checks. */
export function flattenOverflow(items: readonly OverflowItem[]): OverflowLeaf[] {
  return items.flatMap((it) => (it.children?.length ? it.children : [it]));
}

export function runOverflow(p: PageControlsProps, v: string, watch?: WatchItems) {
  if (v.startsWith("mode:")) { p.onSetDisplayMode?.(v.slice(5) as DisplayMode); return; }
  switch (v) {
    case "watch": watch?.page.toggle(); return;
    case "done": p.onDone(); return;
    case "vim": p.onToggleVim?.(); return;
    case "duplicate": p.onDuplicate?.(); return;
    case "save-template": p.onSaveTemplate?.(); return;
    case "related": p.onRelated?.(); return;
    case "analytics": p.onAnalytics?.(); return;
    case "comments": p.onToggleComments?.(); return;
    case "assistant": p.onAssistant?.(); return;
    case "export": p.onExport?.(); return;
    case "export-html": p.onExportHtml?.(); return;
    case "print": p.onPrint?.(); return;
    case "history": p.onHistory?.(); return;
    case "attachments": p.onAttachments?.(); return;
    case "share": p.onShare?.(); return;
    case "restrict": p.onRestrict?.(); return;
    case "freeze": p.onFreeze?.(); return;
    case "delete": p.onDelete?.(); return;
    case "deleteForever": p.onDeleteForever?.(); return;
  }
}

// Status in the title band: draft/unpublished badges, plus the TOC toggle on public pages, which have
// no page header.
export function PageStatus(p: PageControlsProps) {
  const { t } = useTranslation();
  if (!p.publishState && !p.onToggleToc) return null;
  return (
    <div className="pointer-events-auto flex items-center gap-2" data-testid="page-status">
      {p.publishState === "draft" && <Badge data-testid="draft-badge">{t("page.draft")}</Badge>}
      {p.publishState === "unpublished" && <Badge tone="accent" data-testid="unpublished-badge">{t("page.unpublishedChanges")}</Badge>}
      {p.onToggleToc && (
        <ToggleButton
          pressed={!!p.tocOpen}
          onToggle={p.onToggleToc}
          icon={<List size={16} />}
          label={t("toc.toggle")}
          testId="toc-toggle"
        />
      )}
    </div>
  );
}

// Loads the watch state only once the ⋯ menu opens. The row stays disabled until it loads so a fast
// click cannot toggle the wrong way.
function useWatchItem(pageId: string | undefined, active: boolean): WatchItems | undefined {
  const { t } = useTranslation();
  const pageState = useWatchState(active ? pageId : undefined, "page");
  const pageToggle = useToggleWatch(pageId, "page");
  if (!pageId) return undefined;
  return {
    page: {
      watching: pageState.data?.watching ?? false,
      toggle: () => pageToggle.mutate(pageState.data, { onError: problemToast(t) }),
      disabled: pageToggle.isPending || pageState.isPending,
    },
  };
}

// Edit-mode writing controls: display-mode segment and vim toggle.
function WritingControls(p: PageControlsProps) {
  const { t } = useTranslation();
  if (!p.editing) return null;
  const dm = p.displayMode ?? "live";
  const showMode = !!p.onSetDisplayMode;
  const showVim = !!p.onToggleVim && p.showVimToggle !== false;
  if (!showMode && !showVim) return null;
  return (
    <div className="mr-1 flex h-8 flex-none items-center gap-0.5 rounded-md border border-border bg-panel p-0.5" data-testid="writing-controls">
      {/* The segmented RadioGroup provides arrow keys and a roving tab stop. */}
      {showMode && (
        <span data-testid="displaymode-segment" data-mode={dm} className="flex">
          <RadioGroup
            variant="segmented"
            value={dm}
            onChange={(v) => p.onSetDisplayMode!(v as DisplayMode)}
            ariaLabel={t("page.displayMode")}
            testId="displaymode"
            className="h-7 gap-0.5 border-0 bg-transparent p-0"
            optionClassName="h-7 justify-center rounded-[5px] px-2.5 py-0 leading-none"
            options={DISPLAY_MODES.map(({ mode, labelKey }) => ({ value: mode, label: t(labelKey) }))}
          />
        </span>
      )}
      {showMode && showVim && <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border" />}
      {showVim && (
        // aria-disabled plus a click guard keeps the explanation tooltip firing (`disabled` would not).
        <button
          type="button"
          data-testid="vim-toggle"
          data-tip={p.vimForcedOff ? t("page.vimTouchDisabled") : t("page.vimMode")}
          aria-label={p.vimForcedOff ? t("page.vimTouchDisabled") : t("page.vimMode")}
          aria-pressed={!!p.vim}
          data-active={p.vim || undefined}
          aria-disabled={p.vimForcedOff || undefined}
          onClick={() => { if (!p.vimForcedOff) p.onToggleVim?.(); }}
          className={`inline-flex h-7 items-center gap-1 rounded-[5px] px-2 text-sm leading-none transition-colors duration-[120ms] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring aria-disabled:cursor-default aria-disabled:opacity-50 ${
            p.vim ? "bg-panel-2 font-medium text-foreground" : "text-fg-dim hover:text-foreground"}`}
        >
          <SquareTerminal size={14} aria-hidden />
          <span>Vim</span>
        </button>
      )}
    </div>
  );
}

// The primary slot: Edit in view mode, Done + Publish in edit mode, in the same position.
function PrimaryActions(p: PageControlsProps & { folded?: boolean }) {
  const { t } = useTranslation();
  const dirty = useDirty(p.dirtySignal);
  const canPublish = p.canPublish || dirty;
  if (p.editing) {
    return (
      <>
        {!p.folded && <HeaderButton testId="view-toggle" variant="default" label={t("page.done")} text={t("page.done")} icon={<Check size={14} />} onClick={p.onDone} />}
        {p.onPublish && (
          <HeaderButton testId="publish-page" variant="primary" label={t("page.publish")} text={t("page.publish")} disabled={p.publishing || !canPublish} onClick={p.onPublish}
            icon={p.publishing ? <span data-testid="publish-spinner" className="inline-flex"><Loader2 size={14} className="animate-spin" /></span> : <Send size={14} />} />
        )}
      </>
    );
  }
  // An inert placeholder keeps the row from jumping while the capability loads.
  if (p.capabilityPending) return <HeaderButton testId="edit-toggle-pending" variant="default" label={t("page.edit")} text={t("page.edit")} disabled />;
  if (!p.canEdit) return null;
  return <HeaderButton testId="edit-toggle" variant="primary" label={t("page.edit")} text={t("page.edit")} icon={<Pencil size={14} />} onClick={p.onEdit} />;
}

/**
 * The header's right group. `folded` (phones and narrow windows) keeps only the primary action and the
 * ⋯. Everything the wide header shows as a button moves into the menu's first group.
 */
export function PageHeaderActions(p: PageControlsProps & { folded?: boolean; presence?: ReactNode }) {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false); // watch state is fetched on menu open
  const watch = useWatchItem(p.pageId, menuOpen);
  const overflow = overflowItems(p, t, watch, { folded: p.folded });
  return (
    <div role="group" aria-label={t("page.headerLabel")} className="flex flex-none items-center gap-1" data-testid="page-header-actions" data-folded={p.folded || undefined} data-tip-side="bottom">
      {p.presence && <div className="mr-1 flex">{p.presence}</div>}
      {!p.folded && <WritingControls {...p} />}
      {!p.folded && p.onToggleComments && (
        <HeaderButton testId="comments-toggle" pressed={!!p.commentsOpen} onClick={p.onToggleComments}
          label={p.openComments ? t("page.commentsCount", { count: p.openComments }) : t("page.comments")}
          icon={<MessageSquare size={16} />} text={p.openComments ? String(p.openComments) : undefined} />
      )}
      {!p.folded && p.onHistory && (
        <HeaderButton testId="history-toggle" pressed={!!p.historyOpen} onClick={p.onHistory} label={t("page.history")} icon={<History size={16} />} />
      )}
      {/* Kept at every width: it is the only way to open the TOC on a phone. */}
      {p.onToggleToc && (
        <HeaderButton testId="toc-toggle" pressed={!!p.tocOpen} onClick={p.onToggleToc} label={t("toc.toggle")} icon={<List size={16} />} />
      )}
      {/* Outlined, since a ghost Share button looked disabled. */}
      {!p.folded && p.onShare && <HeaderButton testId="share-page" variant="default" label={t("page.share")} text={t("page.share")} icon={<ACTION_ICONS.share size={16} />} onClick={p.onShare} />}
      <PrimaryActions {...p} />
      {overflow.length > 0 && (
        <OverflowMenu items={overflow} onSelect={(v) => runOverflow(p, v, watch)} label={t("page.moreActions")}
          triggerClassName={`${HB} w-8 [@media(pointer:coarse)]:w-11 ${HB_GHOST}`} onOpenChange={setMenuOpen} />
      )}
    </div>
  );
}
