import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { Compartment, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { headingsExtension, extractHeadings, type Heading } from "./headings";
import { taskProgressExtension, type TaskProgress } from "./task-progress";
import type { DocStats } from "./doc-stats";
import { connect, connectEphemeral } from "./collab";
import { mountLivePreview, mountPublishedView, vimCompartmentContent, displayModeContent, searchPhrasesContent } from "./editor-livepreview";
import { earlyClick, focusIsTaken, placeOfClick, startOfText, type EarlyClick } from "./ready-caret";
import { useTranslation } from "react-i18next";
import { createPortal } from "react-dom";
import { BacklinksFooter, attachBacklinksFooterHost } from "./backlinks-footer";
import { buildSearchPhrases } from "./search-phrases";
import { changeSharedText } from "./shared-text";
import { wireToc } from "./toc-wiring";
import { pageLinkMarkdown } from "./live-preview/paste-linkify";
import type { DisplayMode, MacroTheme, ListSource } from "./live-preview/decorations";
import { redrawMacros, taskStatePosAt } from "./live-preview/decorations";
import { viewTaskRevertChange } from "./view-task-revert";
import { createLivenessGate, type TaskFlip } from "./task-save";
import { writeWhenLive } from "./vim-write";
import { notify } from "../ui/toast";
import { createViewTaskToggler, type ViewTaskToggler } from "./view-task-toggle";
import i18n from "../i18n";
import { useTheme } from "../app/ThemeProvider";
import { makeMacroPresence } from "./macro-presence";
import { makeResolverSet } from "./resolver-set";
import { makeLinkStatusResolver } from "./link-status";
import { makeMemberStatusResolver } from "./member-status";
import { MemberMentionPicker } from "./MemberMentionPicker";
import { makeEmbedFrameabilityChecker } from "./embed-frameability-resolver";
import { PageEmbedPicker } from "./PageEmbedPicker";
import { EmbedUrlModal } from "./EmbedUrlModal";
import { LinkPromptModal } from "./LinkPromptModal";
import { TagPickerModal } from "./TagPickerModal";
import { TemplatePickerDialog } from "../sidebar/TemplatePickerDialog";
import type { PageEmbedPicker as PageEmbedPickerFn, TemplateInsertPicker as TemplateInsertPickerFn } from "./live-preview/palette";
import type { EmbedUrlPrompt as EmbedUrlPromptFn, LinkPromptResult as LinkPromptResultFn } from "./live-preview/decorations";
import { refreshTitleDictionary, useEmbedProviders, useTitleDictionary } from "../data/queries";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { titleLinksRefresh, type TitleLinkSource, type LinkPreviewSource } from "./live-preview/title-links-deco";
import type { TitleEntry } from "./live-preview/title-links";
import { apiFetch } from "../data/apiClient";
import { makePageListSource } from "./page-list-source";
import { createAnchor, resolveAnchor } from "./comment-anchors";
import { setCommentRanges, type CommentRange } from "./live-preview/comment-highlights";
import type { DirtySignal } from "./dirtySignal";
import type { Liveness } from "./collab";
import type { Bearer } from "../data/apiClient";
import { extractFrontmatterIcon, iconChange } from "../lib/page-icon";

// Inline-comment integration surface for the host (CommentsPanel via PageRoute).
export interface InlineAnchorInput { anchorStart: string; anchorEnd: string; quotedText: string }
export interface InlineThread { threadId: string; anchorStart: string; anchorEnd: string; resolved: boolean }
export type AnchorGetter = () => InlineAnchorInput | null;

// Derived from the provider to avoid a direct y-protocols dependency.
type Awareness = NonNullable<ReturnType<typeof connect>["provider"]["awareness"]>;

export interface EditorUser {
  name: string;
  color: string;
  // Avatar URL (OIDC `picture`). Without one the UI shows initials.
  picture?: string | null;
  // Colour seed (the member's sub), so a rename doesn't recolour. Guests have none.
  seed?: string;
}

export type EditorCapability = "view" | "edit";

// 'view' is the read-only published snapshot, 'edit' the live-preview surface on the draft.
type SurfaceKey = "view" | "edit";

// Before the first sync the Y.Text is empty and typing would merge into whatever arrives, so
// `edit` stays read-only.
export function surfaceIsEditable(surfaceKey: SurfaceKey, syncedOnce: boolean): boolean {
  return surfaceKey === "edit" && syncedOnce;
}

export interface EditorProps {
  docName: string;
  // Needed by page-scoped resolvers (diagrams, transclude). Without it those macros show source.
  pageId?: string;
  // Share-link surface. Guests also pass pageId, so this flag is what keeps member-only sources
  // (title dictionary, backlinks, lists) out.
  guestSurface?: boolean;
  // "Links to this page" footer. Guests and pages without a pageId get none.
  backlinksFooter?: boolean;
  // Collab credential. A getter must be ref-stable: a new identity destroys the provider and Y.Doc.
  token: string | (() => Promise<string>);
  collabUrl: string;
  user: EditorUser;
  // UI-only edit gate. The collab server enforces access. Defaults to view.
  capability?: EditorCapability;
  // API bearer ("" for the cookie session). Must be stable, or the view is rebuilt (caret and undo
  // history lost).
  apiToken?: Bearer;
  // Published markdown, shown in view mode.
  publishedMd?: string | null;
  // Show the edit surface (edit capability only) and enable the vim keymap.
  editing?: boolean;
  // Whether this person may edit is still being asked.
  preparing?: boolean;
  vim?: boolean;
  displayMode?: DisplayMode;
  // Omit to hide the image button.
  onUploadImage?: (file: File) => Promise<{ ref: string; alt: string } | null>;
  // AI entry in the selection toolbar. Needs apiToken.
  aiAvailable?: boolean;
  // Inline comments to highlight, resolved against the live doc.
  inlineComments?: InlineThread[];
  // Set to a getter that builds an anchor from the selection (null if empty).
  anchorGetterRef?: MutableRefObject<AnchorGetter | null>;
  // Getter for the live body, used by export/print on unpublished pages.
  docTextRef?: MutableRefObject<(() => string) | null>;
  // Frontmatter icon writer, set while connected. Null removes the icon, and it returns false before sync. onDraftIcon
  // reports the draft's icon, undefined once disconnected.
  iconWriterRef?: MutableRefObject<((icon: string | null) => boolean) | null>;
  // Appends `[Title](/p/<id>)` on a new line. Returns false before sync.
  linkAppenderRef?: MutableRefObject<((pageId: string, title: string) => boolean) | null>;
  onDraftIcon?: (icon: string | null | undefined) => void;
  // Table of contents: headings, scroll-spy and jump-to-offset.
  onHeadings?: (headings: Heading[]) => void;
  onActiveHeading?: (from: number | null) => void;
  onVisibleHeadings?: (froms: number[]) => void;
  onScrollActivity?: () => void;
  tocJumpRef?: MutableRefObject<((from: number) => void) | null>;
  onTaskProgress?: (p: TaskProgress) => void;
  onDocStats?: (s: DocStats) => void;
  // "Unpublished changes" store. Not React state, so writes never re-render.
  dirtySignal?: DirtySignal;
  // Fires when whether edits reach the server changes.
  onLiveness?: (state: Liveness) => void;
  // Fires when "a local edit has not reached the server" flips.
  onUnsyncedChanges?: (unsynced: boolean) => void;
  // Lets the guest session register its reconnect handler.
  registerReconnect?: (fn: (() => void) | null) => void;
  // The connection's awareness for the header facepile (null on close).
  onAwareness?: (awareness: import("./macro-presence").AwarenessLike | null) => void;
  // vim :q, :wq and :w. They are captured at mount, so pass stable callbacks.
  onExitEdit?: () => void;
  onPublish?: () => void;
  onPublishStay?: () => void;
  // Persists a view-mode checkbox toggle. Checkboxes are disabled without it. The host must apply the flip
  // in its serial chain right before the POST: the server rejects (409) a draft with more than one
  // pending flip. `checked` is the pre-click state. Pass a stable callback.
  onToggleTask?: (index: number, flip: TaskFlip, checked: boolean) => Promise<void>;
}

function userField(user: EditorUser) {
  return { name: user.name, color: user.color, colorLight: tint(user.color), picture: user.picture ?? null };
}

// 20% alpha selection tint for either hsl(...) or #rrggbb.
function tint(color: string): string {
  return color.startsWith("hsl(") ? color.replace(/\)\s*$/, " / 0.2)") : `${color}33`;
}

// The collab connection (keyed on docName/token/collabUrl) and the CodeMirror surface have separate
// lifecycles, so mode and vim toggles never reconnect or drop presence.
// memo keeps host re-renders from re-rendering the editor.
export const Editor = memo(function Editor({ docName, pageId, guestSurface = false, backlinksFooter = false, token, collabUrl, user, capability = "view", apiToken = "" as Bearer, publishedMd = null, editing = false, preparing = false, vim = false, displayMode = "live", onUploadImage, aiAvailable = false, inlineComments, anchorGetterRef, docTextRef, iconWriterRef, linkAppenderRef, onDraftIcon, onHeadings, onActiveHeading, onVisibleHeadings, onScrollActivity, tocJumpRef, onTaskProgress, onDocStats, dirtySignal, onLiveness, onUnsyncedChanges, registerReconnect, onAwareness, onPublish, onPublishStay, onExitEdit, onToggleTask }: EditorProps) {
  const previewRef = useRef<HTMLDivElement>(null);
  // Backlinks footer portal target: one element, moved into each surface's scroller on remount.
  const [footerHost] = useState(() => {
    const el = document.createElement("div");
    el.className = "wks-backlinks-footer-host";
    return el;
  });
  const showBacklinksFooter = backlinksFooter && !guestSurface && !!pageId;
  const { theme } = useTheme();
  const collabRef = useRef<ReturnType<typeof connect> | null>(null);
  // Whether edits reach the server. A ref: a re-render would remount the surface, and mount-time
  // callbacks need the current value.
  const liveRef = useRef(false);
  const livenessGate = useRef(createLivenessGate()).current;
  // `:w` / `:wq` wait briefly for the connection, then report that publishing failed.
  const vimWriteDeps = useRef({
    isLive: () => liveRef.current,
    whenLive: (ms: number) => livenessGate.whenLive(ms),
    notPublished: () => { notify.error(i18n.t("toast.vimWriteNotPublished")); },
  }).current;
  // Unsaved: an unacknowledged edit, or a checkbox tick still being saved.
  const unsyncedParts = useRef({ collab: false, ticks: false });
  const reportUnsynced = useCallback((part: "collab" | "ticks", v: boolean) => {
    unsyncedParts.current[part] = v;
    onUnsyncedChangesRef.current?.(unsyncedParts.current.collab || unsyncedParts.current.ticks);
  }, []);
  // One per Editor so a pending tick survives switching to edit. Created in an effect so
  // StrictMode's trial unmount doesn't leave a disposed instance.
  const taskTogglerRef = useRef<ViewTaskToggler | null>(null);
  useLayoutEffect(() => {
    const toggler = createViewTaskToggler({
      text: () => collabRef.current?.ytext ?? null,
      isLive: () => liveRef.current,
      whenLive: (ms) => livenessGate.whenLive(ms),
      published: () => publishedMdRef.current ?? "",
      onToggleTask: (index, flip, checked) => onToggleTaskRef.current?.(index, flip, checked) ?? Promise.resolve(),
      onUnsaved: (v) => reportUnsynced("ticks", v),
    });
    taskTogglerRef.current = toggler;
    return () => {
      toggler.dispose();
      livenessGate.close();
      if (taskTogglerRef.current === toggler) taskTogglerRef.current = null;
    };
  }, [livenessGate, reportUnsynced]);
  // Why `live` is false, for the stall timer.
  const reasonRef = useRef<Liveness["reason"]>(null);
  // Reconnect function for the stalled-sync retry button. Member pages pass no registerReconnect.
  const localReconnectRef = useRef<(() => void) | null>(null);
  // Host callbacks are refs, out of the collab effect's deps (a change would destroy the Y.Doc).
  const onLivenessRef = useRef(onLiveness);
  onLivenessRef.current = onLiveness;
  const onAwarenessRef = useRef(onAwareness);
  const onDraftIconRef = useRef(onDraftIcon);
  onDraftIconRef.current = onDraftIcon;
  onAwarenessRef.current = onAwareness;
  const onUnsyncedChangesRef = useRef(onUnsyncedChanges);
  onUnsyncedChangesRef.current = onUnsyncedChanges;
  // Latest published text. The mount closure's value may be stale.
  const publishedMdRef = useRef(publishedMd);
  publishedMdRef.current = publishedMd;
  const onToggleTaskRef = useRef(onToggleTask);
  onToggleTaskRef.current = onToggleTask;
  const previewViewRef = useRef<EditorView | null>(null);
  const awarenessRef = useRef<Awareness | null>(null);
  // Compartments reconfigured in place on vim, display-mode and language changes.
  const vimCompartment = useRef(new Compartment()).current;
  const displayModeCompartment = useRef(new Compartment()).current;
  const searchPhrasesCompartment = useRef(new Compartment()).current;
  const { t: tSearch } = useTranslation();
  const { t } = useTranslation();
  const searchPhrases = useMemo(() => buildSearchPhrases(tSearch), [tSearch]);
  const searchPhrasesRef = useRef(searchPhrases);
  searchPhrasesRef.current = searchPhrases;

  const pushHighlights = (view: EditorView | null) => {
    const c = collabRef.current;
    if (!view || !c) return;
    const ranges: CommentRange[] = (inlineComments ?? [])
      .map((t) => {
        const r = resolveAnchor(c.doc, { start: t.anchorStart, end: t.anchorEnd });
        return r ? { from: r.from, to: r.to, resolved: t.resolved } : null;
      })
      .filter((r): r is CommentRange => r !== null);
    view.dispatch({ effects: setCommentRanges.of(ranges) });
  };

  const canEdit = capability === "edit";
  const surfaceKey: SurfaceKey = canEdit && editing ? "edit" : "view";
  // Latched per connection: a reconnect must not turn an active edit surface read-only.
  const [syncedOnce, setSyncedOnce] = useState(false);
  const showEditable = surfaceIsEditable(surfaceKey, syncedOnce);
  // Somebody asked to edit and cannot type yet.
  const gettingReady = editing && (preparing || (canEdit && !syncedOnce));
  // Until then the text area itself has the focus, so that keys press no button left behind, and the
  // editor takes it over from there. A click in the meantime says where the caret goes.
  const earlyClickRef = useRef<EarlyClick | null>(null);
  // The caret of an editor that is rebuilt while it has the focus.
  const caretRef = useRef<{ anchor: number; head: number } | null>(null);
  useLayoutEffect(() => {
    earlyClickRef.current = null;
    if (editing && !focusIsTaken()) previewRef.current?.focus({ preventScroll: true });
  }, [editing, docName]);
  // A connection that never syncs only says "connecting", so a timer turns a long wait into a
  // visible failure.
  const [syncStalled, setSyncStalled] = useState(false);
  const STALL_MS = 10_000;
  useEffect(() => {
    if (!(surfaceKey === "edit" && !syncedOnce)) { setSyncStalled(false); return; }
    setSyncStalled(false);
    const timer = window.setTimeout(() => {
      // Other reasons (unauthenticated, read-only, at-capacity) are not retryable.
      if (reasonRef.current === "connecting" || reasonRef.current === "syncing") setSyncStalled(true);
    }, STALL_MS);
    return () => window.clearTimeout(timer);
  }, [surfaceKey, syncedOnce]);

  const { resolveImageUrl, resolveAttachment, renderDiagram, resolveTransclude } = useMemo(
    () => makeResolverSet({ kind: "page", token: apiToken, pageId: pageId ?? null }),
    [apiToken, pageId],
  );
  // Dead-link strikethrough. It needs an API token, so guests don't get it.
  const linkStatus = useMemo(() => (apiToken ? makeLinkStatusResolver(apiToken) : undefined), [apiToken]);
  // Mentions are member-only. Guests see plain text.
  const memberSurface = !guestSurface && !!pageId && !!apiToken;
  const memberStatus = useMemo(
    () => (memberSurface ? makeMemberStatusResolver(apiToken, pageId ?? null) : undefined),
    [memberSurface, apiToken, pageId],
  );
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false);
  const mentionPickResolve = useRef<((m: { memberId: string; displayName: string } | null) => void) | null>(null);
  const openMemberMentionPicker = useCallback((onPick: (m: { memberId: string; displayName: string } | null) => void) => {
    mentionPickResolve.current = onPick;
    setMentionPickerOpen(true);
  }, []);
  const handleMentionPick = useCallback((m: { memberId: string; displayName: string } | null) => {
    setMentionPickerOpen(false);
    const r = mentionPickResolve.current;
    mentionPickResolve.current = null;
    r?.(m);
  }, []);
  // Allowed embed hosts, memoised so the surface doesn't remount.
  const embedQuery = useEmbedProviders();
  const embedProviders = useMemo(() => embedQuery.data?.providers ?? [], [embedQuery.data]);
  // Frameability probe. The route needs a page id for its view check.
  const checkEmbedFrameability = useMemo(
    () => (pageId ? makeEmbedFrameabilityChecker(apiToken, pageId) : undefined),
    [apiToken, pageId],
  );
  // Pickers opened from the editor: stash the CodeMirror callback, open the modal, resolve with the
  // result (null on cancel).
  const [embedPickerOpen, setEmbedPickerOpen] = useState(false);
  const embedPickResolve = useRef<((id: string | null, title?: string | null) => void) | null>(null);
  const openPageEmbedPicker = useCallback<PageEmbedPickerFn>((onPick) => {
    embedPickResolve.current = onPick;
    setEmbedPickerOpen(true);
  }, []);
  const handleEmbedPick = useCallback((id: string | null, title?: string | null) => {
    setEmbedPickerOpen(false);
    const r = embedPickResolve.current;
    embedPickResolve.current = null;
    r?.(id, title ?? null);
  }, []);
  const [embedUrlState, setEmbedUrlState] = useState<{ open: boolean; current: string }>({ open: false, current: "" });
  const [linkPromptState, setLinkPromptState] = useState<{ open: boolean; init: { text: string; url: string; existing: boolean } }>({ open: false, init: { text: "", url: "", existing: false } });
  const linkPromptResolve = useRef<((r: LinkPromptResultFn) => void) | null>(null);
  const openLinkPrompt = useCallback((init: { text: string; url: string; existing: boolean }, onDone: (r: LinkPromptResultFn) => void) => {
    linkPromptResolve.current = onDone;
    setLinkPromptState({ open: true, init });
  }, []);
  const handleLinkPrompt = useCallback((r: LinkPromptResultFn) => {
    setLinkPromptState((s2) => ({ ...s2, open: false }));
    const resolve = linkPromptResolve.current;
    linkPromptResolve.current = null;
    resolve?.(r);
  }, []);
  const embedUrlResolve = useRef<((url: string | null) => void) | null>(null);
  const openEmbedUrlPrompt = useCallback<EmbedUrlPromptFn>((current, onSubmit) => {
    embedUrlResolve.current = onSubmit;
    setEmbedUrlState({ open: true, current });
  }, []);
  const handleEmbedUrl = useCallback((url: string | null) => {
    setEmbedUrlState((s) => ({ ...s, open: false }));
    const r = embedUrlResolve.current;
    embedUrlResolve.current = null;
    r?.(url);
  }, []);
  const [tagPromptOpen, setTagPromptOpen] = useState(false);
  const tagPromptResolve = useRef<((tag: string | null) => void) | null>(null);
  const openTagPrompt = useCallback((onSubmit: (tag: string | null) => void) => {
    tagPromptResolve.current = onSubmit;
    setTagPromptOpen(true);
  }, []);
  const handleTagPick = useCallback((tag: string | null) => {
    setTagPromptOpen(false);
    const r = tagPromptResolve.current;
    tagPromptResolve.current = null;
    r?.(tag);
  }, []);
  const [tplInsertOpen, setTplInsertOpen] = useState(false);
  const tplInsertResolve = useRef<((body: string | null) => void) | null>(null);
  const openTemplateInsertPicker = useCallback<TemplateInsertPickerFn>((onInsert) => {
    tplInsertResolve.current = onInsert;
    setTplInsertOpen(true);
  }, []);
  const handleTemplateInsertPick = useCallback(async (templateId: string | null) => {
    setTplInsertOpen(false);
    const resolve = tplInsertResolve.current;
    tplInsertResolve.current = null;
    if (!resolve) return;
    if (!templateId) { resolve(null); return; }
    try {
      const tpl = await apiFetch<{ body: string }>(`/templates/${encodeURIComponent(templateId)}`, apiToken);
      resolve(tpl?.body ?? null);
    } catch { resolve(null); }
  }, [apiToken]);

  // Title dictionary (members only), read through a ref so a refetch updates links without a remount.
  const navigateRouter = useNavigate();
  const queryClient = useQueryClient();
  const memberPageId = guestSurface ? undefined : pageId;
  const tagSuggest = useMemo(() => {
    if (!memberPageId) return undefined;
    return (q: string) =>
      apiFetch<{ tag: string; display: string }[]>(`/tags/suggest?q=${encodeURIComponent(q)}`, apiToken).catch(() => null);
  }, [memberPageId, apiToken]);
  const titleDictQ = useTitleDictionary(memberPageId);
  const titleDictRef = useRef<readonly TitleEntry[]>([]);
  useEffect(() => {
    titleDictRef.current = (titleDictQ.data?.entries ?? []).map((e) => ({ title: e.title, pageId: e.id }));
    previewViewRef.current?.dispatch({ effects: titleLinksRefresh.of(null) });
  }, [titleDictQ.data]);
  // Hover-card excerpts for `/p/<id>` links, guests included. The server checks view access and
  // returns 404 for both denied and missing pages.
  const linkPreview = useMemo<LinkPreviewSource | undefined>(() => {
    if (!pageId) return undefined;
    return {
      excerpt: (id: string) =>
        apiFetch<{ title: string; excerpt: string | null; space?: string | null }>(`/pages/${encodeURIComponent(id)}/excerpt`, apiToken)
          .catch((e: unknown) => {
            // 404 means no card. Anything else is transient.
            if ((e as { status?: number })?.status === 404) return null;
            throw e;
          }),
    };
  }, [pageId, apiToken]);
  const titleLinks = useMemo<TitleLinkSource | undefined>(() => {
    if (!memberPageId) return undefined;
    return {
      get dict() { return titleDictRef.current; },
      navigate: (id: string) => navigateRouter(`/p/${id}`),
      excerpt: (id: string) =>
        apiFetch<{ title: string; excerpt: string | null; icon?: string }>(`/pages/${encodeURIComponent(id)}/excerpt`, apiToken)
          .catch(() => null),
      opts: { selfPageId: memberPageId },
    };
  }, [memberPageId, apiToken, navigateRouter]);
  // `:::tagged` / `:::children` lists for members. Guests get a server snapshot.
  const list = useMemo<ListSource | undefined>(() => {
    if (!memberPageId) return undefined;
    return makePageListSource({ pageId: memberPageId, token: apiToken, queryClient, navigate: (id: string) => navigateRouter(`/p/${id}`) });
  }, [memberPageId, apiToken, navigateRouter, queryClient]);
  // The server sends "dict-invalidate" (no pageId) when permissions or titles change. Refetch at
  // once, then coalesce later pings into one trailing refetch. Dropping a ping leaves stale links.
  const dictInvalidateAt = useRef(0);
  const dictPendingTimer = useRef<number | null>(null);
  const onDictStateless = useCallback((data: { payload: string }) => {
    try {
      if ((JSON.parse(data.payload) as { type?: string })?.type !== "dict-invalidate") return;
    } catch { return; }
    const run = () => {
      dictInvalidateAt.current = Date.now();
      dictPendingTimer.current = null;
      void refreshTitleDictionary(queryClient);
    };
    const since = Date.now() - dictInvalidateAt.current;
    if (since >= 2000) { run(); return; }
    if (dictPendingTimer.current !== null) return;
    dictPendingTimer.current = window.setTimeout(run, 2000 - since);
  }, [queryClient]);
  useEffect(() => () => { if (dictPendingTimer.current !== null) window.clearTimeout(dictPendingTimer.current); }, []);

  // Dev-only render counter: typing must not re-render this component.
  if (import.meta.env.DEV) {
    (window as unknown as { __editorRenders?: number }).__editorRenders =
      ((window as unknown as { __editorRenders?: number }).__editorRenders ?? 0) + 1;
  }

  // Collab connection, edit-capable users only (view-only users never join the room). Survives
  // view/edit and vim toggles.
  useLayoutEffect(() => {
    if (!canEdit) return;
    // New Y.Doc: re-arm the read-only-until-synced gate.
    setSyncedOnce(false);
    const c = connect({
      url: collabUrl,
      docName,
      token,
      registerReconnect: (fn) => {
        localReconnectRef.current = fn;
        registerReconnect?.(fn);
      },
      onLiveness: (state) => {
        liveRef.current = state.live;
        reasonRef.current = state.reason;
        livenessGate.set(state);
        onLivenessRef.current?.(state);
      },
      onUnsyncedChanges: (unsynced) => reportUnsynced("collab", unsynced),
    });
    collabRef.current = c;
    awarenessRef.current = c.provider.awareness ?? null;
    c.provider.awareness?.setLocalStateField("user", userField(user));
    onAwarenessRef.current?.((c.provider.awareness as unknown as import("./macro-presence").AwarenessLike | undefined) ?? null);
    c.onSynced(() => setSyncedOnce(true));
    c.provider.on("stateless", onDictStateless);
    // Page icon = frontmatter `icon:`. Writes wait for the first sync so they don't merge into an
    // empty doc.
    let synced = false;
    let lastIcon: string | null | undefined;
    const reportIcon = () => {
      const icon = extractFrontmatterIcon(c.ytext.toString());
      if (icon === lastIcon) return;
      lastIcon = icon;
      onDraftIconRef.current?.(icon);
    };
    c.onSynced(() => { synced = true; reportIcon(); });
    c.ytext.observe(reportIcon);
    if (iconWriterRef) {
      iconWriterRef.current = (icon) => {
        if (!synced) return false;
        const change = iconChange(c.ytext.toString(), icon);
        if (!change) return true;
        return changeSharedText(previewViewRef.current, c.ytext, change);
      };
    }
    if (linkAppenderRef) {
      linkAppenderRef.current = (pageId, title) => {
        if (!synced) return false;
        const text = c.ytext.toString();
        const sep = text.length === 0 || text.endsWith("\n") ? "" : "\n";
        // A line break in a title would split the link in two.
        return changeSharedText(previewViewRef.current, c.ytext, { from: text.length, insert: `${sep}${pageLinkMarkdown(pageId, title.replace(/[\r\n]+/g, " "))}\n` });
      };
    }
    return () => {
      c.ytext.unobserve(reportIcon);
      if (iconWriterRef) iconWriterRef.current = null;
      if (linkAppenderRef) linkAppenderRef.current = null;
      onDraftIconRef.current?.(undefined);
      c.provider.off("stateless", onDictStateless);
      onAwarenessRef.current?.(null);
      c.disconnect();
      // Not close(): a replacement connection may follow, and a waiting tick should use it.
      livenessGate.set({ live: false, reason: "connecting" });
      collabRef.current = null;
      awarenessRef.current = null;
    };
    // user and registerReconnect are left out: either would rebuild the Y.Doc. Presence has its own
    // effect and registerReconnect is stable.
  }, [docName, token, collabUrl, canEdit, onDictStateless]);

  // The surface: remounts on surface change, on the same connection.
  useLayoutEffect(() => {
    // Dev-only: counts EditorView rebuilds.
    if (import.meta.env.DEV) {
      (window as unknown as { __editorViewRemounts?: number }).__editorViewRemounts =
        ((window as unknown as { __editorViewRemounts?: number }).__editorViewRemounts ?? 0) + 1;
    }
    const previewHost = previewRef.current!;
    const views: { destroy(): void }[] = [];

    // View mode, and edit mode before first sync, show the published snapshot.
    if (!showEditable) {
      caretRef.current = null;
      // Clickable checkboxes for editors. view-task-toggle.ts handles failures.
      const onToggleTaskInView = canEdit && onToggleTask
        ? (index: number, _from: number, checked: boolean) => {
            // The widget already flipped the box. Undo it if the flip is not stored.
            taskTogglerRef.current?.toggle(index, checked, () => {
              const pv = previewViewRef.current;
              // After a switch to edit this ref is the live document, so leave it alone.
              if (!pv || pv !== v) return;
              const change = viewTaskRevertChange(pv.state.doc.toString(), publishedMdRef.current ?? "", index);
              if (change) pv.dispatch({ changes: change });
            });
          }
        : undefined;
      const v = mountPublishedView(previewHost, publishedMd ?? "", { resolveImageUrl, resolveAttachment, renderDiagram, resolveTransclude, embedProviders, checkEmbedFrameability, onToggleTask: onToggleTaskInView, titleLinks, linkPreview, list, linkStatus, memberStatus });
      views.push(v);
      previewViewRef.current = v;
      if (anchorGetterRef) anchorGetterRef.current = null;
      if (docTextRef) docTextRef.current = null;
      const tocCleanup = wireToc(v, { onHeadings, onActiveHeading, onVisibleHeadings, onScrollActivity, tocJumpRef, onTaskProgress, onDocStats });
      const detachFooter = attachBacklinksFooterHost(footerHost, v.scrollDOM, previewHost);
      return () => {
        detachFooter();
        tocCleanup();
        // A click put the focus inside this copy. It stays with the text area for the editor that follows.
        if (previewHost.contains(document.activeElement)) previewHost.focus({ preventScroll: true });
        views.forEach((x) => x.destroy());
        previewViewRef.current = null;
        previewHost.replaceChildren();
      };
    }

    const c = collabRef.current;
    if (!c) return;
    const previewView = mountLivePreview(previewHost, c.ytext, c.provider, {
      readOnly: false,
      guestSurface,
      // `!guestSurface` is redundant today but keeps member-only AI off share links.
      aiTransform: aiAvailable && !guestSurface && apiToken ? { bearer: apiToken } : undefined,
      resolveImageUrl,
      resolveAttachment,
      renderDiagram,
      resolveTransclude,
      embedProviders,
      checkEmbedFrameability,
      openPageEmbedPicker,
      ...(memberSurface ? { openMemberMentionPicker } : {}),
      openEmbedUrlPrompt,
      openLinkPrompt,
      tagSuggest,
      openTagPrompt,
      // Withheld for guests: the template fetch would 403.
      openTemplateInsertPicker: guestSurface ? undefined : openTemplateInsertPicker,
      uploadImage: onUploadImage,
      vim,
      vimCompartment,
      displayMode,
      displayModeCompartment,
      searchPhrases: searchPhrasesRef.current,
      searchPhrasesCompartment,
      onExitEdit,
      // `:wq` / `:w` share the publish button's liveness gate.
      onPublish: onPublish && writeWhenLive(vimWriteDeps, onPublish),
      onPublishStay: onPublishStay && writeWhenLive(vimWriteDeps, onPublishStay),
      // Non-persisted room for a co-edited macro modal (Excalidraw). The user is published so remote
      // cursors match the page's carets.
      ephemeralCollab: (anchor: string) => {
        const session = connectEphemeral({ url: collabUrl, docName, anchor, token });
        try { session.awareness?.setLocalStateField("user", userField(user)); } catch { /* awareness gone */ }
        return session;
      },
      // Badge for co-editors on a macro whose modal is open here.
      macroPresence: c.provider.awareness ? makeMacroPresence(c.provider.awareness) : undefined,
      // Co-editing nested editor islands over ephemeral rooms (server access check as for Excalidraw).
      // Without awareness, islands stay local.
      coEditHost: c.provider.awareness
        ? {
            awareness: c.provider.awareness as unknown as import("./macro-presence").AwarenessLike,
            connect: (anchor: string) => {
              const session = connectEphemeral({ url: collabUrl, docName, anchor, token });
              try { session.awareness?.setLocalStateField("user", userField(user)); } catch { /* awareness gone */ }
              return session;
            },
          }
        : undefined,
      titleLinks,
      linkPreview,
      list,
      linkStatus,
      memberStatus,
      selfPageId: pageId,
    });
    views.push(previewView);
    previewViewRef.current = previewView;

    if (docTextRef) docTextRef.current = () => previewView.state.doc.toString();
    if (anchorGetterRef) {
      anchorGetterRef.current = () => {
        const sel = previewView.state.selection.main;
        if (sel.empty) return null;
        const { start, end } = createAnchor(c.ytext, sel.from, sel.to);
        return { anchorStart: start, anchorEnd: end, quotedText: previewView.state.doc.sliceString(sel.from, sel.to) };
      };
    }
    pushHighlights(previewView);
    const text = previewView.state.doc.toString(), click = earlyClickRef.current;
    if (caretRef.current) {
      const at = (pos: number) => Math.min(pos, text.length);
      previewView.dispatch({ selection: { anchor: at(caretRef.current.anchor), head: at(caretRef.current.head) } });
    } else {
      previewView.dispatch({ selection: { anchor: click ? placeOfClick(click, text) : startOfText(text) }, scrollIntoView: !!click });
    }
    if (caretRef.current || document.activeElement === previewHost) previewView.focus();
    earlyClickRef.current = null;
    const tocCleanup = wireToc(previewView, { onHeadings, onActiveHeading, onVisibleHeadings, onScrollActivity, tocJumpRef, onTaskProgress, onDocStats });
    const detachFooter = attachBacklinksFooterHost(footerHost, previewView.scrollDOM, previewHost);

    return () => {
      detachFooter();
      tocCleanup();
      const { anchor, head } = previewView.state.selection.main;
      caretRef.current = previewView.hasFocus ? { anchor, head } : null;
      views.forEach((v) => v.destroy());
      previewViewRef.current = null;
      if (anchorGetterRef) anchorGetterRef.current = null;
      if (docTextRef) docTextRef.current = null;
      previewHost.replaceChildren();
      // Clear this surface's presence: yCollab doesn't null `cursor` on destroy, so peers would keep
      // seeing a ghost.
      try {
        c.provider.awareness?.setLocalStateField("cursor", null);
        c.provider.awareness?.setLocalStateField("macroEdit", null);
      } catch { /* awareness gone */ }
    };
    // vim is applied by reconfigure, so it never remounts. showEditable can flip with surfaceKey unchanged.
  }, [docName, token, collabUrl, surfaceKey, showEditable, resolveImageUrl, resolveAttachment, renderDiagram, resolveTransclude, embedProviders, checkEmbedFrameability, openPageEmbedPicker, openEmbedUrlPrompt, openLinkPrompt, openTemplateInsertPicker, onUploadImage, titleLinks, linkPreview, tagSuggest, openTagPrompt]);

  // Reconfigure vim, display mode and search phrases in place.
  useEffect(() => {
    const v = previewViewRef.current;
    if (!v || surfaceKey !== "edit") return;
    v.dispatch({ effects: vimCompartment.reconfigure(vimCompartmentContent(vim)) });
  }, [vim, surfaceKey, vimCompartment]);

  useEffect(() => {
    const v = previewViewRef.current;
    if (!v || surfaceKey !== "edit") return;
    v.dispatch({ effects: displayModeCompartment.reconfigure(displayModeContent(displayMode)) });
  }, [displayMode, surfaceKey, displayModeCompartment]);

  useEffect(() => {
    const v = previewViewRef.current;
    if (!v || surfaceKey !== "edit") return;
    v.dispatch({ effects: searchPhrasesCompartment.reconfigure(searchPhrasesContent(searchPhrases)) });
  }, [searchPhrases, surfaceKey, searchPhrasesCompartment]);

  // Redraw macros that bake in theme colours. Pass the resolved theme: <html data-theme> is still
  // stale because child effects run before ThemeProvider's.
  useEffect(() => {
    const resolved: MacroTheme = theme === "system"
      ? (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light")
      : theme;
    previewViewRef.current?.dispatch({ effects: redrawMacros.of(resolved) });
  }, [theme]);

  // Apply publishedMd changes to the read-only surface without remounting.
  useEffect(() => {
    if (showEditable) return;
    const v = previewViewRef.current;
    if (!v) return;
    const next = publishedMd ?? "";
    const cur = v.state.doc.toString();
    if (cur === next) return;
    // Minimal diff, so unchanged widgets survive and a checkbox toggle animates in place.
    let s = 0;
    const maxS = Math.min(cur.length, next.length);
    while (s < maxS && cur.charCodeAt(s) === next.charCodeAt(s)) s++;
    let e = 0;
    const maxE = Math.min(cur.length - s, next.length - s);
    while (e < maxE && cur.charCodeAt(cur.length - 1 - e) === next.charCodeAt(next.length - 1 - e)) e++;
    v.dispatch({ changes: { from: s, to: cur.length - e, insert: next.slice(s, next.length - e) } });
  }, [publishedMd, showEditable]);

  useEffect(() => { pushHighlights(previewViewRef.current);
  }, [inlineComments]);

  // Optimistic dirty flag from a DOM `input` listener. A Yjs/CodeMirror observer here broke presence.
  useEffect(() => {
    if (!dirtySignal || !(canEdit && editing)) return;
    const host = previewRef.current;
    const onInput = () => dirtySignal.set(true);
    host?.addEventListener("input", onInput);
    return () => host?.removeEventListener("input", onInput);
  }, [canEdit, editing, surfaceKey, dirtySignal]);

  // Name/colour changes update awareness without a rebuild.
  useEffect(() => {
    awarenessRef.current?.setLocalStateField("user", userField(user));
  }, [user.name, user.color, user.picture]);

  // Whether the interactive editor is up (surfaceKey is already "edit" before sync).
  const syncState = surfaceKey === "edit" ? (syncedOnce ? "ready" : "loading") : undefined;

  return (
    <div className="h-full" data-mode={surfaceKey} data-editor-sync={syncState}>
      <section className="relative flex h-full min-h-0 min-w-0 flex-col" data-pane="preview">
        {/* min-w-0 lets a wide table scroll instead of widening the editor. */}
        <div
          ref={previewRef}
          className={`flex min-h-0 min-w-0 flex-1 flex-col outline-none${gettingReady ? " cursor-progress" : ""}`}
          tabIndex={editing ? -1 : undefined}
          {...(gettingReady ? { role: "group", "aria-busy": true, "aria-label": t("page.editorSyncing") } : {})}
          // Fires for a mouse and for a tap, and not for a scroll by touch.
          onMouseDown={gettingReady ? (e) => { if (e.button === 0) earlyClickRef.current = earlyClick(previewViewRef.current, { x: e.clientX, y: e.clientY }); } : undefined}
        />
        {/* Overlay while syncing. After STALL_MS it becomes a failure with retry. */}
        {gettingReady && (
          <div
            className="pointer-events-none absolute inset-x-0 top-0 z-[1] flex justify-center"
            style={{ paddingTop: "var(--wks-band-h, 0px)" }}
            data-testid={syncStalled ? "editor-sync-failed" : "editor-sync-loading"}
            role="status"
            aria-live="polite"
          >
            {syncStalled ? (
              <div className="mt-3 flex items-center gap-2 rounded-md bg-panel-2 px-3 py-1.5 text-xs text-fg-dim shadow-sm">
                <span>{t("page.editorSyncFailed")}</span>
                <button
                  type="button"
                  className="pointer-events-auto cursor-pointer rounded border-0 bg-transparent p-0 font-medium text-[var(--accent)] underline hover:no-underline"
                  data-testid="editor-sync-failed-retry"
                  onClick={() => localReconnectRef.current?.()}
                >
                  {t("common.loadRetry")}
                </button>
              </div>
            ) : (
              <div className="mt-3 rounded-md bg-panel-2 px-3 py-1.5 text-xs text-fg-dim shadow-sm">
                {t("page.editorSyncing")}
              </div>
            )}
          </div>
        )}
      </section>
      {showBacklinksFooter && createPortal(<BacklinksFooter pageId={pageId!} />, footerHost)}
      <PageEmbedPicker open={embedPickerOpen} onPick={handleEmbedPick} />
      {memberSurface && <MemberMentionPicker open={mentionPickerOpen} token={apiToken} pageId={pageId!} onPick={handleMentionPick} />}
      <EmbedUrlModal open={embedUrlState.open} current={embedUrlState.current} onSubmit={handleEmbedUrl} />
      <LinkPromptModal open={linkPromptState.open} init={linkPromptState.init} onDone={handleLinkPrompt} />
      <TagPickerModal open={tagPromptOpen} onSubmit={handleTagPick} />
      {/* No spaceId here, so "This space" lists every space template the user can view. */}
      <TemplatePickerDialog open={tplInsertOpen} spaceId={null} onClose={() => handleTemplateInsertPick(null)} onPick={handleTemplateInsertPick} />
    </div>
  );
});
