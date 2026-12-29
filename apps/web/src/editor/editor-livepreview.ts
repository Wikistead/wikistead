import { EditorView, minimalSetup } from "codemirror";
import { bandClearancePx } from "./band-clearance";
import { dropCursor } from "@codemirror/view";
import { tooltips, keymap } from "@codemirror/view";
import { EditorState, Prec, type Compartment, type Extension } from "@codemirror/state";
import { vim, getCM } from "@replit/codemirror-vim";
import { markdownExtension } from "./markdown-config";
import { sharedText } from "./shared-text";
import type * as Y from "yjs";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { livePreview, selectionTouched, reAnchorAfterReveal, atomClipboard, atomSelectionTint, livePreviewTheme, linkClicks, blockEntry, atomHiddenCaretGuard, wysiwygInlineSkip, motionKeyTracker, vimEnabled, displayMode, guestSurfaceFacet, imageResolver, attachmentResolver, diagramRenderer, transcludeResolver, listSource, linkStatusResolver, memberStatusResolver, type MemberStatusResolver, type MemberMentionPicker, embedAllowlist, embedFrameabilityCheck, embedUrlPrompt, linkPrompt, tagSuggestSource, tagPrompt, checkboxControl, enterMacroCommand, nestedDeleteChange, ephemeralCollab, macroPresence, coEditHost, nestedLivePreviewConfig, type ImageResolver, type AttachmentResolver, type DiagramRenderer, type TranscludeResolver, type ListSource, type LinkStatusResolver, type EmbedFrameabilityCheck, type DisplayMode, type EphemeralCollabFactory, type MacroPresence, type CoEditHost, type EmbedUrlPrompt, type TagSuggestSource, type TagPrompt, type LinkPrompt } from "./live-preview/decorations";
import { figureClicks } from "./live-preview/figure-clicks";
import { deadLinks } from "./live-preview/dead-links";
import { mentionStatus } from "./live-preview/mention-status";
import { blockAnchors } from "./live-preview/block-anchor";
import { commentHighlights, commentHighlightTheme } from "./live-preview/comment-highlights";
import { listEditing } from "./live-preview/list-edit";
import { pasteLinkify } from "./live-preview/paste-linkify";
import { titleLinkDecorations, titleLinkHover, titleLinkSource, linkPreviewSource, type TitleLinkSource, type LinkPreviewSource } from "./live-preview/title-links-deco";
import { floatingToolbar } from "./live-preview/toolbar";
import type { Bearer } from "../data/apiClient";
import { slashPalette, type PageEmbedPicker, type TemplateInsertPicker } from "./live-preview/palette";
import { contextMenu } from "./live-preview/context-menu";
import { codeFenceSettingsPanel } from "./live-preview/fence-settings-panel";
import { vimExCommands } from "./live-preview/vim-ex";
import { macroFold } from "./macros";
import { registerVimFold } from "./live-preview/vim-fold";
import { registerVimHalfPage } from "./live-preview/vim-halfpage";
import { atomDelete, atomYank, vimWysiwygCaretGuard } from "./live-preview/vim-atom";
import { vimClipboardPaste } from "./live-preview/vim-clipboard";
import { blockDrag } from "./live-preview/block-drag";
import { everforestHighlight } from "./everforest-highlight";
import { mathField } from "./live-preview/math";
import { macroEdit, nestedSelectionField, setNestedSelection } from "./live-preview/macro-edit";
import { headingAnchors } from "./live-preview/heading-anchor";
import { checkboxTouchHit } from "./live-preview/checkbox-touch-hit";
import { search, searchKeymap } from "@codemirror/search";
import type { ImageUploader } from "./live-preview/commands";
import { attachFileDrop } from "./live-preview/image-drop";
import { cmTheme } from "../styles/cm-theme";
import { remoteCursors } from "./remote-cursors";
import { macroPresenceOverlay, macroPresencePublisher } from "./macro-presence-overlay";
import { affordanceLayout } from "./live-preview/affordance-layout";

// Translated search-panel phrases, in a host-owned Compartment. No map means CM's English.
export const searchPhrasesContent = (map: Record<string, string> | undefined): Extension =>
  map ? EditorState.phrases.of(map) : [];

// vim keymap plus the vimEnabled flag. With vim off it carries find/replace instead, since vim has
// its own `/` and `:%s`.
export const vimCompartmentContent = (on: boolean) =>
  (on ? [vim(), vimEnabled.of(true)] : [vimEnabled.of(false), keymap.of(searchKeymap)]);

// Reading uses readOnly but stays editable: editable.of(false) drops focus, which kills the vim
// keymap for good. Task checkboxes stay clickable. The drop cursor exists only while editing.
export const displayModeContent = (m: DisplayMode) =>
  m === "reading"
    ? [displayMode.of(m), EditorState.readOnly.of(true), EditorView.editable.of(true)]
    : [displayMode.of(m), EditorState.readOnly.of(false), EditorView.editable.of(true), dropCursor()];

// codemirror-vim omits za/zo/zc. Map them onto CodeMirror folding. Idempotent.
registerVimFold();
// codemirror-vim's <C-d>/<C-u> wrap at the document ends, so use a clamped half-page motion.
registerVimHalfPage();

// HMR doesn't rebuild the EditorView, so reload instead of running stale extensions (dev only).
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());

// The header band overlays the editor top (height in --wks-band-h). On phones it scrolls away.
function headerBandPx(view: EditorView): number {
  return bandClearancePx(view.dom);
}

// Max extra scroll per keypress (half a line), so the view catches up without the caret jumping.
const CATCH_UP_PX = 12;
// scrollIntoView clearance: header band on top, floating controls below (72px matches .cm-content's
// 4.5rem padding-bottom, so keep them in sync).
const bandScrollMargins = EditorView.scrollMargins.of((view) => ({ top: headerBandPx(view), bottom: 72 }));

// Mount options for the shared decoration/keymap layer.
export interface LivePreviewSharedOpts {
  readOnly?: boolean;
  /** The page id for the context menu's block-reference entry (outer surface only). */
  selfPageId?: string;
  resolveImageUrl?: ImageResolver;
  resolveAttachment?: AttachmentResolver;
  renderDiagram?: DiagramRenderer;
  resolveTransclude?: TranscludeResolver;
  embedProviders?: readonly string[];
  /** Host-mediated per-URL frameability probe. Absent = the old synchronous fallback. */
  checkEmbedFrameability?: EmbedFrameabilityCheck;
  openPageEmbedPicker?: PageEmbedPicker;
  openEmbedUrlPrompt?: EmbedUrlPrompt;
  // The link dialog (insert/edit/unlink in WYSIWYG). It also reaches nested editors through these opts.
  openLinkPrompt?: LinkPrompt;
  tagSuggest?: TagSuggestSource; // view-filtered (member surfaces)
  openTagPrompt?: TagPrompt; // :::tagged tag picker
  openTemplateInsertPicker?: TemplateInsertPicker;
  uploadImage?: ImageUploader;
  titleLinks?: TitleLinkSource;
  linkPreview?: LinkPreviewSource; // hover excerpt for `/p/<id>` links, members and guests
  list?: ListSource;
  linkStatus?: LinkStatusResolver;
  /** Body-mention chip status for member surfaces. Its presence makes chips clickable. */
  memberStatus?: MemberStatusResolver;
  /** The `@` member picker for member edit surfaces. Guests never get it. */
  openMemberMentionPicker?: MemberMentionPicker;
  searchPhrases?: Record<string, string>; // translated search-panel phrases
  // Share-link guest mount, outer and nested editors alike.
  guestSurface?: boolean;
}

// `nested: true` is a short-lived nested editor: no block drag or host actions, and vim/displayMode
// are static facets instead of Compartments.
export interface LivePreviewLayerEnv {
  nested: boolean;
  vim?: boolean;
  displayMode?: DisplayMode;
  container?: HTMLElement; // the slash palette's stable DOM host (outer surface only)
}

// Decorations and keymaps shared by the outer surface and nested editors so they can't drift.
// Collab is added by mountLivePreview only: a nested editor must never bind to the canonical Y.Text
// (it writes back on blur via replaceSource).
export function buildLivePreviewExtensions(opts: LivePreviewSharedOpts, env: LivePreviewLayerEnv): Extension {
  const readOnly = env.nested ? false : !!opts.readOnly; // nested editors only mount on editable surfaces
  return [
    // Nested editors never open in Reading or Source.
    ...(env.nested ? [vimEnabled.of(!!env.vim), displayMode.of(env.displayMode ?? "live")] : []),
    guestSurfaceFacet.of(!!opts.guestSurface),
    // Not in minimalSetup. Without it vim blockwise visual collapses to one line.
    EditorState.allowMultipleSelections.of(true),
    markdownExtension(),
    everforestHighlight, // after minimalSetup's default, so it wins
    livePreviewTheme,
    livePreview,
    // Lets reveal ignore the mount selection, so a doc opens rendered.
    selectionTouched,
    // Places block affordances against one origin so they can't overlap.
    affordanceLayout,
    // Keeps the caret on screen when a diagram re-renders taller.
    reAnchorAfterReveal,
    mathField, // KaTeX, reveal-on-cursor atoms
    macroFold, // vim za/zo
    macroEdit, // inline macro edit and Esc exit
    // Empty-caret copy/cut on a block atom takes the whole block.
    atomClipboard,
    atomSelectionTint, // selection tint on crossed atoms
    // Ctrl+Enter enters the macro at the caret. High precedence beats vim's Enter.
    Prec.high(keymap.of([{ key: "Ctrl-Enter", run: enterMacroCommand }])),
    // Backspace/Delete on a selected nested macro removes just that macro (like vim `dd`).
    ...(readOnly ? [] : [Prec.high(keymap.of((["Backspace", "Delete"]).map((key) => ({ key, run: (view) => {
      const sel = view.state.field(nestedSelectionField, false);
      if (!sel) return false;
      const ch = nestedDeleteChange(view.state, sel.anchor);
      if (!ch) return false;
      view.dispatch({ changes: ch, effects: setNestedSelection.of(null), userEvent: "delete" });
      view.focus();
      return true;
    } })))) ]),
    ...(readOnly ? [] : [listEditing]),
    // Without their own menu, right-clicks bubble to the outer editor and act on the whole container.
    ...(readOnly ? [] : [contextMenu({
      selfPageId: env.nested ? undefined : opts.selfPageId,
      uploadImage: env.nested ? undefined : opts.uploadImage,
    })]),
    ...(readOnly ? [] : [pasteLinkify()]), // Ctrl+Shift+V still pastes plain
    // Auto internal links. `titleLinks` is already view-filtered, so mounting this can't leak titles.
    titleLinkDecorations(),
    titleLinkHover(),
    ...(opts.titleLinks ? [titleLinkSource.of(opts.titleLinks)] : []),
    ...(opts.linkPreview ? [linkPreviewSource.of(opts.linkPreview)] : []),
    // Checkbox clicks flip `[ ]`/`[x]` in the doc.
    ...(readOnly ? [] : [checkboxControl.of({ mode: "edit" })]),
    linkClicks,
    figureClicks, // click opens full screen
    // Every block decoration is a single motion stop.
    ...(readOnly ? [] : [motionKeyTracker, blockEntry, atomHiddenCaretGuard, wysiwygInlineSkip, atomDelete, atomYank, vimWysiwygCaretGuard]),
    // vim p/P can read the OS clipboard. Nested editors skip linkify, as with Ctrl+V.
    ...(readOnly ? [] : [vimClipboardPaste(env.nested === true)]),
    // Drag grips for top-level blocks. A drag across a nested boundary has no defined target.
    ...(readOnly || env.nested ? [] : [blockDrag]),
    headingAnchors,
    checkboxTouchHit, // coarse pointers only
    commentHighlightTheme,
    commentHighlights,
    ...(opts.resolveImageUrl ? [imageResolver.of(opts.resolveImageUrl)] : []),
    ...(opts.resolveAttachment ? [attachmentResolver.of(opts.resolveAttachment)] : []),
    // Macros never fetch. The host renders diagrams and transclusions.
    ...(opts.renderDiagram ? [diagramRenderer.of(opts.renderDiagram)] : []),
    ...(opts.resolveTransclude ? [transcludeResolver.of(opts.resolveTransclude)] : []),
    ...(opts.list ? [listSource.of(opts.list)] : []), // members only
    deadLinks, // inert without linkStatus
    blockAnchors, // hide ` ^id` markers
    ...(opts.linkStatus ? [linkStatusResolver.of(opts.linkStatus)] : []),
    mentionStatus, // inert without memberStatus
    ...(opts.memberStatus ? [memberStatusResolver.of(opts.memberStatus)] : []),
    ...(opts.embedProviders ? [embedAllowlist.of(opts.embedProviders)] : []),
    ...(opts.checkEmbedFrameability ? [embedFrameabilityCheck.of(opts.checkEmbedFrameability)] : []),
    ...(opts.openEmbedUrlPrompt ? [embedUrlPrompt.of(opts.openEmbedUrlPrompt)] : []),
    ...(opts.openLinkPrompt ? [linkPrompt.of(opts.openLinkPrompt)] : []),
    ...(opts.tagSuggest ? [tagSuggestSource.of(opts.tagSuggest)] : []),
    ...(opts.openTagPrompt ? [tagPrompt.of(opts.openTagPrompt)] : []),
    search({ top: true }),
    // The outer surface puts phrases in a Compartment. Nested editors take them statically.
    ...(env.nested ? [searchPhrasesContent(opts.searchPhrases)] : []),
    // The container keeps the hidden file input across CM DOM updates. Nested editors get no host actions.
    ...(readOnly ? [] : [slashPalette(env.nested ? {} : { uploadImage: opts.uploadImage, container: env.container, openPageEmbedPicker: opts.openPageEmbedPicker, openTemplateInsertPicker: opts.openTemplateInsertPicker, openMemberMentionPicker: opts.openMemberMentionPicker })]),
  ];
}

// The editing surface: live preview on the canonical Y.Text. vim, display mode and search phrases
// are in caller-owned Compartments so toggles don't drop collab. vim goes first for precedence.
export function mountLivePreview(
  parent: HTMLElement,
  ytext: Y.Text,
  provider: HocuspocusProvider,
  opts: LivePreviewSharedOpts & { vim?: boolean; vimCompartment?: Compartment; displayMode?: DisplayMode; displayModeCompartment?: Compartment; searchPhrasesCompartment?: Compartment; onExitEdit?: () => void; onPublish?: () => void; onPublishStay?: () => void; ephemeralCollab?: EphemeralCollabFactory; macroPresence?: MacroPresence; coEditHost?: CoEditHost; aiTransform?: { bearer: Bearer } } = {},
): EditorView {
  const view = new EditorView({
    doc: ytext.toString(),
    extensions: [
      ...(opts.vimCompartment ? [opts.vimCompartment.of(vimCompartmentContent(!!opts.vim))] : [vimEnabled.of(false)]),
      ...(opts.displayModeCompartment ? [opts.displayModeCompartment.of(displayModeContent(opts.displayMode ?? "live"))] : [displayMode.of(opts.displayMode ?? "live")]),
      ...(opts.searchPhrasesCompartment ? [opts.searchPhrasesCompartment.of(searchPhrasesContent(opts.searchPhrases))] : [searchPhrasesContent(opts.searchPhrases)]),
      minimalSetup,
      // Fixed positioning lets tooltips escape overflow:hidden ancestors.
      tooltips({ position: "fixed" }),
      cmTheme,
      EditorView.lineWrapping,
      // Keep the caret clear of the band and controls. Margins must stay small (large ones break tooltip
      // placement), so scrolloff is a separate listener.
      bandScrollMargins,
      // vim-style scrolloff on pure caret moves. Pointer selections and jumps are excluded, so a click
      // never moves the view.
      EditorView.updateListener.of((u) => {
        if (!u.selectionSet || u.docChanged) return;
        if (u.transactions.some((tr) => tr.isUserEvent("select.pointer") || tr.isUserEvent("select.jump"))) return;
        const view = u.view;
        const prevHead = u.startState.selection.main.head;
        requestAnimationFrame(() => {
          const head = view.state.selection.main.head;
          const coords = view.coordsAtPos(head);
          if (!coords) return;
          const box = view.scrollDOM.getBoundingClientRect();
          const band = box.height * 0.25;
          const above = coords.top < box.top + band;
          const below = coords.bottom > box.bottom - band;
          if (!above && !below) return;
          // Scroll directly: scrollIntoView would add the scrollMargins facet on top and the caret see-saws.
          const need = below ? coords.bottom - (box.bottom - band) : box.top + band - coords.top;
          // A caret far past the edge catches up over a few keypresses instead of lurching.
          const prev = view.coordsAtPos(Math.min(prevHead, view.state.doc.length));
          const moved = prev ? Math.abs(coords.top - prev.top) : 0;
          const step = Math.min(need, moved + CATCH_UP_PX);
          if (step <= 0) return;
          view.scrollDOM.scrollTop += below ? step : -step;
        });
      }),
      buildLivePreviewExtensions(opts, { nested: false, container: parent }),
      // Dev-only hooks on `window`, read by e2e tests.
      ...(import.meta.env.DEV ? [EditorView.updateListener.of((u) => {
        const w = window as Window & { __lpHeadLine?: number; __lpHeadLineLog?: number[]; __lpSel?: { from: number; to: number; head: number; anchor: number }; __lpRanges?: { from: number; to: number }[]; __lpBlocks?: { fromLine: number; toLine: number }[]; __lpMathAtoms?: { fromLine: number; toLine: number }[]; __lpAtomic?: { fromLine: number; toLine: number }[]; __lpVimInsert?: boolean };
        if (u.selectionSet) {
          const s = u.state.selection.main;
          w.__lpHeadLine = u.state.doc.lineAt(s.head).number;
          w.__lpSel = { from: s.from, to: s.to, head: s.head, anchor: s.anchor };
          w.__lpRanges = u.state.selection.ranges.map((r) => ({ from: r.from, to: r.to })); // one per line in blockwise vim
          // Caret-line history (e.g. [1,2,3,4,6] means line 5 was skipped).
          (w.__lpHeadLineLog ??= []).push(w.__lpHeadLine);
          if (w.__lpHeadLineLog.length > 60) w.__lpHeadLineLog.shift();
        }
        w.__lpVimInsert = !!getCM(u.view)?.state.vim?.insertMode;
        // Math atoms live in a field blockEntry doesn't read, so they're exposed separately.
        const bs = u.state.field(livePreview, false)?.blocks ?? [];
        w.__lpBlocks = bs.map((b) => ({ fromLine: u.state.doc.lineAt(b.from).number, toLine: u.state.doc.lineAt(b.to).number }));
        const mathAtomic = u.state.field(mathField, false)?.atomic;
        const mathRanges: { fromLine: number; toLine: number }[] = [];
        mathAtomic?.between(0, u.state.doc.length, (from, to) => { mathRanges.push({ fromLine: u.state.doc.lineAt(from).number, toLine: u.state.doc.lineAt(to).number }); });
        w.__lpMathAtoms = mathRanges;
        // All atomic ranges, including `:::` fence markers.
        const atomic = u.state.field(livePreview, false)?.atomic;
        const atomicRanges: { fromLine: number; toLine: number }[] = [];
        atomic?.between(0, u.state.doc.length, (from, to) => { atomicRanges.push({ fromLine: u.state.doc.lineAt(from).number, toLine: u.state.doc.lineAt(to).number }); });
        w.__lpAtomic = atomicRanges;
        // Equal line tops mean two lines collapsed and j/k will skip one.
        try {
          const cl = u.state.doc.lineAt(u.state.selection.main.head).number;
          const tops: { line: number; top: number | null }[] = [];
          for (let n = Math.max(1, cl - 4); n <= Math.min(u.state.doc.lines, cl + 4); n++) {
            const c = u.view.coordsAtPos(u.state.doc.line(n).from);
            tops.push({ line: n, top: c ? Math.round(c.top) : null });
          }
          (w as unknown as { __lpLineTops?: unknown }).__lpLineTops = tops;
        } catch { /* not laid out */ }
      })] : []),
      // Temporary rooms for collab-capable modals.
      ...(opts.ephemeralCollab ? [ephemeralCollab.of(opts.ephemeralCollab)] : []),
      ...(opts.macroPresence ? [macroPresence.of(opts.macroPresence)] : []),
      sharedText(ytext, provider.awareness),
      remoteCursors,
      // Outline and avatar on macros someone else is editing.
      ...(opts.macroPresence ? [macroPresenceOverlay] : []),
      // Publishes the local user's open inline editor to peers.
      ...(opts.macroPresence ? [macroPresencePublisher] : []),
      // Shared temporary Y.Text for a co-occupied nested editor.
      ...(opts.coEditHost ? [coEditHost.of(opts.coEditHost)] : []),
      // Editable surface only. The shared layer comes first so vim-visual state exists before the toolbar
      // reads it. No `aiTransform`, no AI section.
      ...(!opts.readOnly ? [floatingToolbar(opts.aiTransform), codeFenceSettingsPanel(), vimExCommands({ exitEdit: opts.onExitEdit, publish: opts.onPublish, publishStay: opts.onPublishStay })] : []),
      nestedLivePreviewConfig.of((env) => buildLivePreviewExtensions(opts, { nested: true, ...env })),
      ...(opts.readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
    ],
  });

  // Drag-and-drop and paste of files.
  if (!opts.readOnly && opts.uploadImage) attachFileDrop(view, opts.uploadImage);

  const host = document.createElement("div");
  host.className = "lp-editor-host";
  host.appendChild(view.dom);
  parent.appendChild(host);

  return view;
}

// Read-only published markdown. Viewers never join the collab room, so drafts never reach them.
export function mountPublishedView(
  parent: HTMLElement,
  markdown: string,
  // onToggleTask is set only for editors on a page without unpublished changes. Otherwise checkboxes
  // are disabled.
  opts: { resolveImageUrl?: ImageResolver; resolveAttachment?: AttachmentResolver; renderDiagram?: DiagramRenderer; resolveTransclude?: TranscludeResolver; embedProviders?: readonly string[]; checkEmbedFrameability?: EmbedFrameabilityCheck; onToggleTask?: (index: number, from: number, checked: boolean) => void; titleLinks?: TitleLinkSource; linkPreview?: LinkPreviewSource; list?: ListSource; linkStatus?: LinkStatusResolver; memberStatus?: MemberStatusResolver } = {},
): EditorView {
  const view = new EditorView({
    doc: markdown,
    extensions: [
      minimalSetup,
      cmTheme,
      EditorView.lineWrapping,
      bandScrollMargins, // TOC jumps must clear the band here too
      markdownExtension(),
      everforestHighlight,
      livePreviewTheme,
      livePreview,
      mathField, // KaTeX
      linkClicks,
      figureClicks,
      headingAnchors,
      checkboxTouchHit,
      titleLinkDecorations(),
      titleLinkHover(),
      ...(opts.titleLinks ? [titleLinkSource.of(opts.titleLinks)] : []),
      ...(opts.linkPreview ? [linkPreviewSource.of(opts.linkPreview)] : []),
      checkboxControl.of(opts.onToggleTask ? { mode: "view", onToggle: opts.onToggleTask } : null),
      ...(opts.resolveImageUrl ? [imageResolver.of(opts.resolveImageUrl)] : []),
      ...(opts.resolveAttachment ? [attachmentResolver.of(opts.resolveAttachment)] : []),
      ...(opts.renderDiagram ? [diagramRenderer.of(opts.renderDiagram)] : []),
      ...(opts.resolveTransclude ? [transcludeResolver.of(opts.resolveTransclude)] : []),
      ...(opts.list ? [listSource.of(opts.list)] : []),
      deadLinks,
      blockAnchors,
      ...(opts.linkStatus ? [linkStatusResolver.of(opts.linkStatus)] : []),
      mentionStatus,
      ...(opts.memberStatus ? [memberStatusResolver.of(opts.memberStatus)] : []),
      ...(opts.embedProviders ? [embedAllowlist.of(opts.embedProviders)] : []),
      ...(opts.checkEmbedFrameability ? [embedFrameabilityCheck.of(opts.checkEmbedFrameability)] : []),
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
    ],
  });
  const host = document.createElement("div");
  host.className = "lp-editor-host";
  host.appendChild(view.dom);
  parent.appendChild(host);
  return view;
}
