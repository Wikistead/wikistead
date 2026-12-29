import { syntaxTree, foldedRanges, foldEffect, unfoldEffect } from "@codemirror/language";
import i18n from "../../i18n";
import { notify } from "../../ui/toast";
import { Facet, StateField, StateEffect, EditorState, EditorSelection, Prec, type Range, type Extension, type Text as CmText } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  WidgetType,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { findFenceMacro, findDirectiveMacro, isDiagramFence, editModeOf, hasEditUI, asMacroSource, type FenceMacro, type MacroTheme, type MacroSource, type MacroTier, type EditUI, type EditUIController } from "../macros/registry";
import { autoDemote } from "../macros/tier-cap";
import { fenceLang, fenceBody, macroFenceAt, directiveMacroAt, directiveChainAt, tableBlockAt } from "../macros/fence";
import { splitPipeRow, delimiterAligns, tableSourceEditable, toHtml, toPipe, representableAsPipe, tableFence, tableAlignOf, type TableAlign } from "../macros/table-model";
import { currentMacroTheme } from "../macros/theme";
import { parseDirectiveOpen, resolveDirectiveRanges, serializeDirectiveAttrs } from "../macros/directive-parser";
import { parseFrontmatterRange, FrontmatterWidget } from "./frontmatter";
import { parseFenceLine, parseFenceInfo, serializeFenceInfo, CALLOUT_TYPES, type FenceAlign } from "@wikistead/macro-render";
import { macroDisplayName, macroPlaceholder, deniedEmbedLabel, macroFailed } from "../macros/placeholder";
import { renderWhenReady } from "../macros/render-when-ready";
import { loadingBlock, failedNotice, trackSize, recallSize, rememberSize, imageLoading } from "../../ui/loading-block";
import { renderMarkdownToDom, renderCalloutPanel, appendMarkdownInto, buildFenceHeader, buildLinkList, withListHost, withTranscludeHost, withDiagramHost, withEmbedHost, dispatchMacroRender, ICON_CLOSE, ICON_DOWNLOAD, ICON_FOOTNOTE_BACK, ICON_EXPAND, ICON_ATTACHMENT } from "../macros/md-render";
import { setActiveTabIndex } from "../macros/layout-directives";
import { buildEmbedElement } from "../macros/embed";
import { FIGURE_CLASS, markFigure } from "../macros/figure";
import { noteCalloutMacro } from "../macros/callout";
import { countTasks, renderProgressRing, updateProgressRing } from "../macros/progress";
import { calloutTypeOption } from "../macros/callout-type-ui";
import { renderCellInline } from "../macros/table-cell-dom";
import { markTableFit, tableScrollBox } from "../macros/table-fit";
import { openMacroModal } from "./macro-modal";
import { calloutHeight, htmlTableHeight, pipeTableHeight } from "./widget-height";
import { macroRenderActiveField, setMacroRenderActive, makeInnerEditHost, minimalChange, nestedSelectionField, setNestedSelection, nestedEditActiveField, setNestedEditActive, slotEditField, setSlotEditActive, type NestedSelection, type SlotEdit } from "./macro-edit";
import { mountSourceEditor } from "../macros/source-editor";
import { Vim, getCM } from "@replit/codemirror-vim";
import { fenceSettingsField, toggleFenceSettings } from "./fence-settings-panel";
import type * as Y from "yjs";
import type { EphemeralSession } from "../collab";
import { ephemeralBody } from "../ephemeral-island";
import { IslandCoEditController } from "../island-coedit-controller";
import { isPeerEditingIsland, type AwarenessLike } from "../macro-presence";
import { inOwnField } from "./own-field";
import { tableInlineEditor } from "./table-edit";
import { tableTier } from "../macros/table";
import type { InlineController, HostSurfaceOptions, HostSurfaceHandle } from "../macros/registry";
import { CAPACITY_REASONS, capacityNoticeBodyKey } from "../liveness";
import { treeChanged } from "./tree-changed";
export type { MacroTheme }; // re-exported so the Editor can type the redrawMacros payload
// Rendered diagram macros are centred by default and take a fence `align=` attribute (others don't).

/** Align class for a macro wrap, or null. An empty macro is never aligned: its placeholder is full width. */
export function alignClassFor(name: string, body: string, align: FenceAlign): string | null {
  if (body.trim() === "") return null;
  if (isDiagramFence(name)) return `cm-lp-align-${align}`; // centred by default
  if (name === "table" && align !== "left") return `cm-lp-align-${align}`; // left is the default
  return null;
}
// Atom macros have nothing to type at the block itself, so their body gets `cursor: default`.
const ATOM_CLASS_MACROS = new Set(["embed-page", "embed-external", "excalidraw", "columns", "tabs", "children"]);

// DOM-free for unit tests. Null when the reason is not a capacity refusal.
export function islandCapacityNotice(reason: string | undefined, isGuest: boolean): { titleKey: string; bodyKey: string } | null {
  if (!CAPACITY_REASONS.has(reason ?? "")) return null;
  return { titleKey: "collab.notSaving.atCapacityTitle", bodyKey: capacityNoticeBodyKey(isGuest) };
}

// Macros do not reveal on cursor, so this only drives vim-aware interaction.
export const vimEnabled = Facet.define<boolean, boolean>({ combine: (v) => (v.length ? v[v.length - 1]! : false) });

// Display mode, independent of vim: "live" (reveal on cursor), "source" (always raw), "reading" and
// "wysiwyg". Display-only, so collaborators each pick their own.
export type DisplayMode = "live" | "source" | "reading" | "wysiwyg";
export const displayMode = Facet.define<DisplayMode, DisplayMode>({ combine: (v) => (v.length ? v[v.length - 1]! : "live") });

// Guest (share link) surface. `guestSurface` is fixed per route, so reading it once is enough.
export const guestSurfaceFacet = Facet.define<boolean, boolean>({ combine: (v) => (v.length ? v[v.length - 1]! : false) });

// A click on a table enters edit mode in every mode. True if it did, so the caller can preventDefault.
function openTableEditing(view: EditorView, pos: number): boolean {
  // Reading is read-only but focusable, so the static TableWidget's click still arrives.
  if (view.state.readOnly) return false;
  const tb = tableBlockAt(view.state, pos);
  if (!tb) return false;
  // An explicit open mounts the rich table editor in every mode. Moving the caret in still shows raw.
  // A table the grid can't hold opens as raw source.
  const raw = !tableSourceEditable(view.state.sliceDoc(tb.from, tb.to));
  view.dispatch({
    effects: setMacroRenderActive.of({ from: tb.from, to: tb.to, raw: raw || undefined }),
    ...(raw ? { selection: EditorSelection.cursor(tb.from) } : {}),
  });
  view.focus();
  return true;
}

// Dev only: decorations are baked into the view at creation, so hot updates run stale code.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());

// Live preview: hide or style Markdown syntax with CodeMirror decorations. They are display-only:
// `Decoration.replace` never changes the document, which stays 1:1 with the Y.Text that remote carets
// are drawn against, so this plugin never dispatches a change.

const strongMark = Decoration.mark({ class: "cm-lp-strong" });
const emphasisMark = Decoration.mark({ class: "cm-lp-emphasis" });
const strikeMark = Decoration.mark({ class: "cm-lp-strike" });
const highlightMark = Decoration.mark({ class: "cm-lp-highlight" }); // `==text==` → <mark>
// Footnotes: `[^label]` renders as superscript and the definition line is muted. Numbering and the end
// list appear only on read-only surfaces.
const footnoteRefMark = Decoration.mark({ class: "cm-lp-footnote-ref" });
const footnoteDefLine = Decoration.line({ attributes: { class: "cm-lp-footnote-def" } });

// Read-only surfaces number the references and collect definitions at the document end, as the public
// reader does. Top level only.
interface DocFootnotes {
  numbers: Map<string, number>; // label → number, in first-reference order
  defRange: Map<string, { from: number; to: number }>; // label → its first definition's node range
  refFirstPos: Map<string, number>; // label → first reference position (the `↩` target)
  order: string[]; // referenced, in number order
  unreferenced: string[]; // unreferenced definitions, still shown muted
}
const footnoteRefLabelD = (text: string): string => text.slice(2, -1); // `[^label]` → label
function collectDocFootnotes(state: EditorState): DocFootnotes | null {
  const dirs = resolveDirectiveRanges(state.doc.toString());
  const insideMacro = (pos: number) => dirs.some((d) => pos > d.from && pos < d.to);
  const doc = state.doc;
  const refOrder: string[] = [];
  const refFirstPos = new Map<string, number>();
  const defRange = new Map<string, { from: number; to: number }>();
  syntaxTree(state).iterate({
    enter: (n) => {
      if (n.name === "FootnoteRef") {
        if (insideMacro(n.from)) return;
        const label = footnoteRefLabelD(doc.sliceString(n.from, n.to));
        if (label) { refOrder.push(label); if (!refFirstPos.has(label)) refFirstPos.set(label, n.from); }
      } else if (n.name === "FootnoteDef") {
        if (insideMacro(n.from)) return;
        const m = /^\[\^([^\]\s]+)\]:/.exec(doc.sliceString(n.from, n.to));
        const label = m?.[1];
        if (label && !defRange.has(label)) defRange.set(label, { from: n.from, to: n.to });
      }
    },
  });
  const numbers = new Map<string, number>();
  const order: string[] = [];
  for (const label of refOrder) if (defRange.has(label) && !numbers.has(label)) { numbers.set(label, numbers.size + 1); order.push(label); }
  const unreferenced = [...defRange.keys()].filter((l) => !numbers.has(l));
  if (order.length === 0 && unreferenced.length === 0) return null;
  return { numbers, defRange, refFirstPos, order, unreferenced };
}

// Scroll through CM (the widget may not be rendered yet), then centre once painted.
function jumpToFootnoteSection(view: EditorView, n: number): void {
  view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.length, { y: "end" }) });
  requestAnimationFrame(() => { view.dom.querySelector(`#fn-${n}`)?.scrollIntoView({ block: "center" }); });
}

// Read-only reference: a superscript number, or a muted `?` when undefined.
class FootnoteRefWidget extends WidgetType {
  constructor(readonly n: number | null) { super(); }
  eq(o: FootnoteRefWidget) { return o.n === this.n; }
  toDOM(view: EditorView) {
    const sup = document.createElement("sup");
    sup.className = "cm-lp-footnote-ref";
    // Reading stays focusable, so without this the click moves the caret and swallows the jump.
    sup.contentEditable = "false";
    if (this.n == null) { sup.classList.add("cm-lp-footnote-undef"); sup.textContent = "?"; return sup; }
    sup.id = `fnref-${this.n}`;
    const a = document.createElement("a");
    a.textContent = String(this.n);
    a.setAttribute("data-testid", `footnote-ref-${this.n}`);
    a.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); jumpToFootnoteSection(view, this.n!); });
    sup.appendChild(a);
    return sup;
  }
  ignoreEvent() { return false; }
}

// Read-only footnote section with `↩` back-links.
class FootnoteSectionWidget extends WidgetType {
  constructor(readonly key: string, readonly items: { n: number; from: number; to: number; refPos: number | null; unref: boolean }[]) { super(); }
  eq(o: FootnoteSectionWidget) { return o.key === this.key; }
  toDOM(view: EditorView) {
    const section = document.createElement("section");
    section.className = "cm-lp-footnotes";
    section.setAttribute("data-testid", "footnotes");
    // Non-editable so the links fire.
    section.contentEditable = "false";
    section.appendChild(document.createElement("hr"));
    const ol = document.createElement("ol");
    ol.className = "cm-lp-footnotes-list";
    for (const it of this.items) {
      const li = document.createElement("li");
      li.className = it.unref ? "cm-lp-footnote-item cm-lp-footnote-unref" : "cm-lp-footnote-item";
      // Explicit numbers: auto-counting would also number the unreferenced items.
      if (!it.unref) { li.id = `fn-${it.n}`; li.value = it.n; }
      const bodySrc = view.state.doc.sliceString(it.from, it.to).replace(/^\[\^[^\]\s]+\]:[ \t]?/, ""); // drop `[^label]: `
      appendMarkdownInto(li, bodySrc); // no innerHTML; .wks-prose styles raw tags
      if (!it.unref && it.refPos != null) {
        li.appendChild(document.createTextNode(" "));
        const back = document.createElement("a");
        back.className = "cm-lp-footnote-back";
        back.innerHTML = ICON_FOOTNOTE_BACK; // trusted constant SVG
        const rp = it.refPos;
        back.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); view.dispatch({ effects: EditorView.scrollIntoView(rp, { y: "center" }) }); });
        li.appendChild(back);
      }
      ol.appendChild(li);
    }
    section.appendChild(ol);
    return section;
  }
  ignoreEvent() { return false; }
}
const inlineCodeMark = Decoration.mark({ class: "cm-lp-inline-code" });
const hide = Decoration.replace({});

const headingLine = (level: number) =>
  Decoration.line({ attributes: { class: `cm-lp-h cm-lp-h${level}` } });
const quoteLine = Decoration.line({ attributes: { class: "cm-lp-quote" } });
const hrLine = Decoration.line({ attributes: { class: "cm-lp-hr" } });
// A standalone image centres itself.

// Code-fence header: filename or language, and a copy button. Not shown in Source.
class FenceHeaderWidget extends WidgetType {
  constructor(readonly lang: string, readonly title: string | undefined, readonly code: string, readonly canCopy: boolean) { super(); }
  eq(o: FenceHeaderWidget) { return o.lang === this.lang && o.title === this.title && o.code === this.code && o.canCopy === this.canCopy; }
  // DOM built by the shared md-render builder. The settings button exists only where the fence-settings
  // field is registered, and resolves the fence from its live position.
  toDOM(view: EditorView) {
    const editable = view.state.field(fenceSettingsField, false) !== undefined;
    let row: HTMLElement;
    row = buildFenceHeader({
      lang: this.lang, title: this.title, code: this.code, canCopy: this.canCopy,
      // Code fences need Ctrl+Alt+Enter (Ctrl+Enter means something else inside one), so say so.
      settingsLabel: i18n.t("contextMenu.codeSettingsWithKey"),
      onSettings: editable ? () => { const pos = view.posAtDOM(row); toggleFenceSettings(view, pos); } : undefined,
    });
    return row;
  }
  ignoreEvent(e: Event) { return e.type !== "mousedown" && e.type !== "click"; }
}

// Block widget heights change after CM measures them (images, child mounts), and vim j/k then drifts.
// Observe every one and re-measure.
export function observeBlockResize(view: EditorView, dom: HTMLElement): ResizeObserver {
  const ro = new ResizeObserver(() => {
    view.requestMeasure();
    consumeReAnchor(view); // a late height change re-anchors a caret pushed off-screen
  });
  ro.observe(dom);
  return ro;
}

// Leaving a revealed diagram block re-mounts it as an atom whose SVG loads async and can push the caret
// off screen. For a short window each resize keeps the caret in view. The first resize alone is only
// the mount.
let reAnchorUntil = 0;
const RE_ANCHOR_MARGIN = 48;
function consumeReAnchor(view: EditorView): void {
  // A deadline, so an unrelated later resize is not caught.
  if (reAnchorUntil === 0 || Date.now() > reAnchorUntil) { reAnchorUntil = 0; return; }
  const head = Math.min(view.state.selection.main.head, view.state.doc.length);
  const coords = view.coordsAtPos(head); // forces a sync measure
  if (!coords) return;
  const box = view.scrollDOM.getBoundingClientRect();
  const offscreen = coords.top < box.top + RE_ANCHOR_MARGIN || coords.bottom > box.bottom - RE_ANCHOR_MARGIN;
  if (offscreen) {
    // Scroll the caret back into view.
    view.dispatch({ effects: EditorView.scrollIntoView(head, { y: "nearest", yMargin: RE_ANCHOR_MARGIN }) });
    return;
  }
  // The drawn caret may predate the growth: re-assert the selection (which changes no block, so the
  // window cannot reopen) if it is off by more than 1px.
  const caretDom = view.dom.querySelector(".cm-cursor-primary") as HTMLElement | null;
  if (caretDom && Math.abs(caretDom.getBoundingClientRect().top - coords.top) > 1) {
    view.dispatch({ selection: EditorSelection.cursor(head) });
  }
}

// A block present now but not before just turned back into a widget. Caret-only moves only.
const RE_ANCHOR_WINDOW_MS = 1200;
export const reAnchorAfterReveal = ViewPlugin.fromClass(
  class {
    update(update: ViewUpdate) {
      if (!update.selectionSet || update.docChanged) return;
      const before = update.startState.field(livePreview, false)?.blocks ?? [];
      const after = update.state.field(livePreview, false)?.blocks ?? [];
      if (after.length === 0) return;
      const wasBlock = (b: { from: number; to: number }) => before.some((p) => p.from === b.from && p.to === b.to);
      if (after.some((b) => !wasBlock(b))) reAnchorUntil = Date.now() + RE_ANCHOR_WINDOW_MS;
    }
  },
);

// A selection crossing a block atom is hidden by its opaque background, so toggle `cm-lp-atom-insel`
// for CSS to paint an overlay. ATOM_BOX_CLASS marks the atom's box, shared by the selection ring,
// peer boxes and tint. New macros opt in by wearing it.
export const ATOM_BOX_CLASS = "cm-lp-atom-box";

export const atomSelectionTint: Extension = ViewPlugin.define((view) => {
  const apply = () => {
    const ranges = view.state.selection.ranges.filter((r) => !r.empty);
    const blocks = view.state.field(livePreview, false)?.blocks ?? [];
    for (const el of Array.from(view.contentDOM.querySelectorAll<HTMLElement>(`.${ATOM_BOX_CLASS}`))) {
      let on = false;
      if (ranges.length && blocks.length) {
        try {
          const p = view.posAtDOM(el);
          const b = blocks.find((bl) => p >= bl.from && p <= bl.to);
          on = !!b && ranges.some((r) => r.to > b.from && r.from < b.to);
        } catch { /* detached node mid-update */ }
      }
      el.classList.toggle("cm-lp-atom-insel", on);
    }
  };
  const plugin = {
    update(u: ViewUpdate) {
      if (u.selectionSet || u.docChanged || u.viewportChanged) requestAnimationFrame(apply);
    },
    destroy() { /* classes die with the DOM */ },
  };
  return plugin;
});

// Copy/cut with an empty caret on a block atom takes the whole block. CM's default would copy only its
// first source line. A capture listener, because CM drops events from widgets with ignoreEvent() true.
// The innermost `.cm-editor` handles it. The block is, in order:
//   - the nested-selection ring;
//   - a collapsed atom under the caret;
//   - the block whose open or close marker line holds the caret (a Live widget click leaves it there);
//     content lines keep line copy;
//   - the last-clicked widget, for those that never park the caret (details bar, container chrome),
//     forgotten on another key, a doc change or a click elsewhere.
function atomCopyBlockFor(state: EditorState): { from: number; to: number } | null {
  const sel = state.selection.main;
  if (!sel.empty) return null;
  const nestedSel = state.field(nestedSelectionField, false);
  if (nestedSel) {
    const m = innermostMacroAt(state, nestedSel.anchor);
    if (m) return m;
  }
  const blocks = state.field(livePreview, false)?.blocks ?? [];
  const b = blocks.find((bl) => sel.head >= bl.from && sel.head <= bl.to);
  if (b) return b;
  const m = innermostMacroAt(state, sel.head);
  if (m) {
    const line = state.doc.lineAt(sel.head);
    const openLine = state.doc.lineAt(m.from);
    const closeLine = state.doc.lineAt(Math.min(m.to, state.doc.length));
    if (line.from === openLine.from || line.from === closeLine.from) return m;
  }
  return null;
}
export const atomClipboard: Extension = ViewPlugin.define((view) => {
  let clickedAnchor: number | null = null; // re-resolved at copy time
  const isCopyChord = (e: KeyboardEvent) =>
    (e.ctrlKey || e.metaKey) && (e.key === "c" || e.key === "C" || e.key === "x" || e.key === "X" || e.key === "Insert");
  const onMousedown = (e: MouseEvent) => {
    const t = e.target as HTMLElement | null;
    if (t?.closest?.(".cm-editor") !== view.dom) return; // a nested editor's event: its own instance records
    if (e.button !== 0) return; // right-click belongs to the context menu
    let anchor = resolveNestedAnchor(t);
    if (anchor == null && t?.closest?.('[contenteditable="false"]')) {
      // Without data-mac-pos, posAtDOM inside a block widget gives its start.
      try { anchor = view.posAtDOM(t); } catch { anchor = null; }
    }
    clickedAnchor = anchor != null && innermostMacroAt(view.state, anchor) ? anchor : null;
  };
  const onKeydown = (e: KeyboardEvent) => {
    // A bare modifier press is part of the chord being formed.
    if (e.key === "Control" || e.key === "Meta" || e.key === "Shift" || e.key === "Alt") return;
    if (!isCopyChord(e)) clickedAnchor = null;
  };
  const onCopyCut = (e: ClipboardEvent) => {
    const isCut = e.type === "cut";
    const t = e.target as HTMLElement | null;
    const ed = t?.closest?.(".cm-editor") ?? null;
    // A target outside every editor (e.g. body) belongs to the focused one, so outer and island never
    // both handle it.
    if (ed ? ed !== view.dom : !view.hasFocus) return;
    if (inOwnField(view, t)) return; // a cut in a table cell must not take the table
    let b = atomCopyBlockFor(view.state);
    if (!b && clickedAnchor != null && view.state.selection.main.empty) b = innermostMacroAt(view.state, Math.min(clickedAnchor, view.state.doc.length));
    if (!b || !e.clipboardData) return; // no block resolves: CM's defaults stand
    const doc = view.state.doc;
    const fromLine = doc.lineAt(b.from);
    const toLine = doc.lineAt(Math.min(b.to, doc.length));
    e.clipboardData.setData("text/plain", view.state.sliceDoc(fromLine.from, toLine.to));
    e.preventDefault(); // also makes CM's own handlers skip the event (eventBelongsToEditor)
    if (isCut && !view.state.readOnly) {
      // Whole lines plus the trailing separator, as Backspace and dd take.
      view.dispatch({ changes: { from: fromLine.from, to: Math.min(toLine.to + 1, doc.length) }, userEvent: "delete.cut" });
    }
  };
  view.dom.addEventListener("mousedown", onMousedown, true);
  view.dom.addEventListener("keydown", onKeydown, true);
  // On document: the target can be outside view.dom (body).
  document.addEventListener("copy", onCopyCut, true);
  document.addEventListener("cut", onCopyCut, true);
  return {
    update(u: ViewUpdate) {
      if (u.docChanged) clickedAnchor = null;
    },
    destroy() {
      view.dom.removeEventListener("mousedown", onMousedown, true);
      view.dom.removeEventListener("keydown", onKeydown, true);
      document.removeEventListener("copy", onCopyCut, true);
      document.removeEventListener("cut", onCopyCut, true);
    },
  };
});

// Bullet glyph cycles per level (indentation / 2, as in list-edit.ts).
const BULLET_GLYPHS = ["•", "◦", "▪"];
class BulletWidget extends WidgetType {
  constructor(readonly level: number) { super(); }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-lp-bullet";
    span.textContent = BULLET_GLYPHS[this.level % BULLET_GLYPHS.length]!;
    return span;
  }
  eq(o: BulletWidget) {
    return o.level === this.level;
  }
}

// Placeholder for an empty block with text from the shared template.
class MacroEmptyLabelWidget extends WidgetType {
  constructor(readonly label: string) { super(); }
  eq(o: MacroEmptyLabelWidget): boolean { return o.label === this.label; }
  toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = "cm-lp-macro-empty";
    el.setAttribute("data-testid", "macro-empty");
    el.textContent = this.label;
    return el;
  }
  ignoreEvent(): boolean { return false; }
}

// :::todo progress ring on the open line, a side:1 widget so offsets are unaffected.
class TodoRingWidget extends WidgetType {
  constructor(readonly done: number, readonly total: number) { super(); }
  eq(o: TodoRingWidget) { return o.done === this.done && o.total === this.total; }
  // Colour alone shows completion (green at 100%).
  toDOM() { return renderProgressRing(this.done, this.total) ?? document.createElement("span"); }
  // Update in place so the stroke-dashoffset transition animates.
  updateDOM(dom: HTMLElement) { return dom instanceof HTMLSpanElement && updateProgressRing(dom, this.done, this.total); }
  ignoreEvent() { return true; } // clicks pass through
}

// :::todo gutter icon centred on the whole block. Lines have uneven heights, so it is positioned from
// the measured sibling lines. eq() keys on counts so edits re-measure.
class TodoIconWidget extends WidgetType {
  constructor(readonly lineCount: number, readonly done: number, readonly total: number) { super(); }
  eq(o: TodoIconWidget) { return o.lineCount === this.lineCount && o.done === this.done && o.total === this.total; }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-lp-todo-icon";
    el.setAttribute("data-testid", "todo-block-icon");
    el.setAttribute("aria-hidden", "true");
    requestAnimationFrame(() => {
      const line = el.closest(".cm-line") as HTMLElement | null;
      if (!line || !line.classList.contains("cm-lp-todo")) return;
      let top = line, bottom = line;
      while (top.previousElementSibling instanceof HTMLElement && top.previousElementSibling.classList.contains("cm-lp-todo")) top = top.previousElementSibling;
      while (bottom.nextElementSibling instanceof HTMLElement && bottom.nextElementSibling.classList.contains("cm-lp-todo")) bottom = bottom.nextElementSibling;
      const blockCenter = (top.getBoundingClientRect().top + bottom.getBoundingClientRect().bottom) / 2;
      const lineTop = line.getBoundingClientRect().top;
      el.style.top = `${blockCenter - lineTop - el.getBoundingClientRect().height / 2}px`;
    });
    return el;
  }
  ignoreEvent() { return true; }
}

// Header button that unwraps :::todo to a plain task list. mousedown is guarded so it never reveals raw.
class TodoDemoteWidget extends WidgetType {
  constructor(readonly from: number) { super(); }
  eq(o: TodoDemoteWidget) { return o.from === this.from; }
  toDOM(view: EditorView) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cm-lp-todo-demote";
    btn.dataset.tip = "Remove the progress ring (back to a plain task list)";
    btn.setAttribute("data-testid", "todo-demote");
    btn.innerHTML = ICON_CLOSE; // trusted constant SVG (glyphs would be font-dependent)
    btn.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); demoteTodoToTaskList(view, this.from); });
    return btn;
  }
}

// Nested ordered lists cycle decimal, lower-alpha, lower-roman. The shown ordinal is the item's
// position. Source markers round-trip unchanged.
function toAlpha(n: number): string {
  let s = "";
  while (n > 0) { n--; s = String.fromCharCode(97 + (n % 26)) + s; n = Math.floor(n / 26); }
  return s || "a";
}
function toRoman(n: number): string {
  const map: [number, string][] = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
  let s = "";
  for (const [v, r] of map) while (n >= v) { s += r; n -= v; }
  return s || "i";
}
function orderedLabel(level: number, ordinal: number): string {
  const style = level % 3; // 0 decimal, 1 lower-alpha, 2 lower-roman
  const body = style === 1 ? toAlpha(ordinal) : style === 2 ? toRoman(ordinal) : String(ordinal);
  return body + ".";
}
class OrderedWidget extends WidgetType {
  constructor(readonly level: number, readonly ordinal: number) { super(); }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-lp-ordinal";
    span.textContent = orderedLabel(this.level, this.ordinal);
    return span;
  }
  eq(o: OrderedWidget) { return o.level === this.level && o.ordinal === this.ordinal; }
}
// A real @lezer SyntaxNodeRef, so .parent/.prevSibling exist.
type TreeNode = { readonly name: string; readonly from: number; readonly to: number; readonly prevSibling: TreeNode | null; readonly parent: TreeNode | null };
const asTree = (node: RenderNode): TreeNode => node.node as unknown as TreeNode;
// 1-based position within the list.
function orderedOrdinal(node: RenderNode): number {
  const item = asTree(node).parent; // ListMark -> ListItem
  let n = 1;
  let sib = item?.prevSibling ?? null;
  while (sib) { if (sib.name === "ListItem") n++; sib = sib.prevSibling; }
  return n;
}
// Depth from ancestor lists, so bullets and ordered lists match regardless of indent width.
function listDepth(node: RenderNode): number {
  let count = 0;
  let p = asTree(node).parent; // start at ListItem
  while (p) { if (p.name === "OrderedList" || p.name === "BulletList") count++; p = p.parent; }
  return Math.max(0, count - 1);
}

// GFM task checkbox. Click handling by surface:
//   - { mode: "edit" }            flip the char in the doc
//   - { mode: "view", onToggle }  published page: the host persists it (see Editor.tsx)
//   - null                        no edit permission: disabled (the server enforces anyway)
export type CheckboxControl =
  | { mode: "edit" }
  | { mode: "view"; onToggle: (index: number, from: number, checked: boolean) => void }
  | null;
export const checkboxControl = Facet.define<CheckboxControl, CheckboxControl>({
  combine: (values) => (values.length ? values[values.length - 1] : null),
});

// Must match TASK_MARKER in apps/server/src/routes/pages.ts so ordinals agree. The server's
// checkbox-only diff guard returns 409 otherwise.
const TASK_RE = /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)\[([ xX])\](?=[ \t])/gm;
// Ordinal of the marker at `markerFrom`, in document order.
function taskIndexAt(docText: string, markerFrom: number): number {
  let i = 0;
  for (const m of docText.matchAll(TASK_RE)) {
    const bracket = m.index + m[1].length; // offset of "["
    if (bracket < markerFrom) i++;
    else break;
  }
  return i;
}

// Offset of the index-th task's state char, or -1. The view surface reports an ordinal from the
// published snapshot. Resolve it against the live draft, since a published offset would corrupt a
// diverged one.
export function taskStatePosAt(docText: string, index: number): number {
  let i = 0;
  for (const m of docText.matchAll(TASK_RE)) {
    if (i === index) return m.index + m[1].length + 1; // "[" is at m.index+m[1].length, so the state char is +1
    i++;
  }
  return -1;
}

// No check-on animation because it reads as flicker.

class CheckboxWidget extends WidgetType {
  // `disabled` is part of identity so a mode change re-renders.
  constructor(readonly checked: boolean, readonly from: number, readonly disabled: boolean) {
    super();
  }
  eq(other: CheckboxWidget) {
    return other.checked === this.checked && other.from === this.from && other.disabled === this.disabled;
  }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = this.checked;
    box.className = "cm-lp-checkbox";
    box.setAttribute("data-testid", "task-checkbox");
    box.dataset.from = String(this.from); // the listener reads position from the element
    const ctl = view.state.facet(checkboxControl);
    box.disabled = this.disabled; // from the control facet
    if (ctl && !this.disabled) {
      // Read state from the DOM, since updateDOM may have reused it.
      box.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const from = Number(box.dataset.from);
        const cur = box.checked;
        if (ctl.mode === "edit") {
          // Editable surface: flipping the doc re-renders the widget.
          view.dispatch({ changes: { from: from + 1, to: from + 2, insert: cur ? " " : "x" } });
        } else {
          // Read-only: flip the view's doc too so progress rings animate now. The refetch replaces it.
          const index = taskIndexAt(view.state.doc.toString(), from);
          view.dispatch({ changes: { from: from + 1, to: from + 2, insert: cur ? " " : "x" } });
          ctl.onToggle(index, from, cur);
        }
      });
      // preventDefault on mousedown does not stop the click activation, which would flip the box back.
      box.addEventListener("click", (e) => e.preventDefault());
    }
    return box;
  }
  // Update in place to avoid a flash. Rebuild only when `disabled` changed (the listener needs rebinding).
  updateDOM(dom: HTMLElement) {
    if (!(dom instanceof HTMLInputElement) || dom.disabled !== this.disabled) return false;
    dom.checked = this.checked;
    dom.dataset.from = String(this.from);
    return true;
  }
  ignoreEvent() {
    return false;
  }
}
const checkbox = (checked: boolean, from: number, disabled: boolean) =>
  Decoration.replace({ widget: new CheckboxWidget(checked, from, disabled) });

// Images are stored as `wks-attachment:<id>`, never a presigned URL (those expire and are bearer
// credentials). The id resolves at render through the download endpoint, which re-checks `view`.
export type ImageResolver = (id: string, opts?: { refresh?: boolean }) => Promise<string | null>;
const noopResolver: ImageResolver = async () => null;
export const imageResolver = Facet.define<ImageResolver, ImageResolver>({
  combine: (values) => values[0] ?? noopResolver,
});

// File attachment resolver. meta() returns the URL plus server-sniffed kind and size (the declared
// content type is untrusted). inlineUrl() returns a blob: URL fetched with the caller's credentials,
// since an <iframe src> cannot send Authorization. Both re-check `view`.
export interface AttachmentMeta { downloadUrl: string; filename: string; sizeBytes: number | null; inlineKind: "pdf" | "image" | "none" }
export interface AttachmentResolver {
  meta(id: string): Promise<AttachmentMeta | null>;
  inlineUrl(id: string): Promise<string | null>;
}
const noopAttachmentResolver: AttachmentResolver = { meta: async () => null, inlineUrl: async () => null };
export const attachmentResolver = Facet.define<AttachmentResolver, AttachmentResolver>({
  combine: (values) => values[0] ?? noopAttachmentResolver,
});

// Host-mediated diagram render: the macro never fetches (host-API is {theme}). The host uses the
// gated, SSRF-guarded server endpoint. Unconfigured keeps the source fence, invalid shows an error,
// an outage says so without blaming the syntax. A bare Blob is success.
export type DiagramRenderResult =
  | Blob //                          success
  | { ok: true; blob: Blob }
  | { ok: false; reason: "degrade" | "invalid" | "unavailable" }
  | null; //                         legacy degrade
export type DiagramRenderer = (lang: string, source: string, theme?: MacroTheme) => Promise<DiagramRenderResult>;
const noopDiagramRenderer: DiagramRenderer = async () => null;

// Normalise the accepted shapes into one.
export function diagramVerdict(r: DiagramRenderResult): { blob: Blob } | { reason: "degrade" | "invalid" | "unavailable" } {
  if (r instanceof Blob) return { blob: r };
  if (r && "ok" in r) return r.ok ? { blob: r.blob } : { reason: r.reason };
  return { reason: "degrade" };
}
export const diagramRenderer = Facet.define<DiagramRenderer, DiagramRenderer>({
  combine: (values) => values[0] ?? noopDiagramRenderer,
});

// Which `/p/<id>` targets the viewer can `view`. The rest are struck through. The server answers from
// authz alone, so missing, deleted, private and cross-tenant look the same. null treats all as alive.
export type LinkStatusResolver = (ids: string[]) => Promise<Set<string> | null>;
export const linkStatusResolver = Facet.define<LinkStatusResolver, LinkStatusResolver | null>({
  combine: (values) => (values.length ? values[values.length - 1]! : null),
});

// Which mentioned ids are live members and can view this page. null keeps chips as authored. Without
// the facet (guests, public) a mention is plain text.
export type MemberStatusResolver = (ids: string[]) => Promise<{ live: Set<string>; canView: Set<string> | null } | null>;
export const memberStatusResolver = Facet.define<MemberStatusResolver, MemberStatusResolver | null>({
  combine: (values) => (values.length ? values[values.length - 1]! : null),
});

// Member picker for the `@` trigger. Null means cancelled.
export type MemberMentionPicker = (onPick: (member: { memberId: string; displayName: string } | null) => void) => void;
export const memberMentionPicker = Facet.define<MemberMentionPicker | null, MemberMentionPicker | null>({
  combine: (vals) => vals.find((v) => v != null) ?? null,
});

// Mirrors `memberMentionId` in @wikistead/macro-render so editor and server agree.
const MEMBER_MENTION_HREF = /^\/members\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
export function mentionMemberId(href: string): string | null {
  const m = MEMBER_MENTION_HREF.exec(href.trim());
  return m ? m[1]!.toLowerCase() : null;
}

// Host-only channel for co-editing a modal macro (Excalidraw). Null means single-user. Returns the whole
// EphemeralSession because openMacroModal needs `onAuthFailed`. mount() sees {doc, awareness, destroy}.
export type EphemeralCollabFactory = (anchor: string) => EphemeralSession;
export const ephemeralCollab = Facet.define<EphemeralCollabFactory, EphemeralCollabFactory | null>({
  combine: (values) => (values.length ? values[values.length - 1]! : null),
});

// A user in a macro modal leaves the page surface, so set(anchor) publishes it on awareness (an extra
// field yCollab ignores) and peers draw a badge. Never touches the doc.
export interface MacroPresencePeer {
  readonly anchor: string; // the macro block's doc-offset key (String(from)), same as the ephemeral room
  readonly name: string;
  readonly color: string;
}
export interface MacroPresence {
  set(anchor: string | null): void; // I am (anchor) / am not (null) editing a macro's modal
  peers(): MacroPresencePeer[]; // remote peers currently editing a macro's modal
  subscribe(cb: () => void): () => void; // notify when peers change (to redraw) and returns an unsubscribe
}
export const macroPresence = Facet.define<MacroPresence, MacroPresence | null>({
  combine: (values) => (values.length ? values[values.length - 1]! : null),
});

// Island co-edit, present on the outer edit surface with live awareness: `awareness` feeds the
// occupancy roster and `connect(anchor)` opens the `:x:` room, under the same server authz check as
// the Excalidraw modal. Edit-capable guests included, view-only ones never get here. Co-edit starts
// at 2+ occupants.
export interface CoEditHost {
  readonly awareness: AwarenessLike;
  connect(anchor: string): EphemeralSession;
}
export const coEditHost = Facet.define<CoEditHost, CoEditHost | null>({
  combine: (values) => (values.length ? values[values.length - 1]! : null),
});

// Rebuilds macro widgets on a theme change. The effect carries the theme: <html data-theme> is still
// stale when the Editor effect fires.
export const redrawMacros = StateEffect.define<MacroTheme>();

// Macro presence is drawn by macro-presence-overlay.ts, which reads the facet and types above.

// Macros whose body the host renders. Others ignore the renderer.
const HOST_RENDERABLE = new Set(["plantuml"]);

// Transclude: the host fetches the referenced page through a route that re-checks `view`. null renders
// a placeholder that does not distinguish denied, cycle or missing.
export type TranscludeResolver = (refId: string) => Promise<string | null>;
const noopTranscludeResolver: TranscludeResolver = async () => null;
export const transcludeResolver = Facet.define<TranscludeResolver, TranscludeResolver>({
  combine: (values) => values[0] ?? noopTranscludeResolver,
});

// `:::tagged` / `:::children` lists from `GET /pages/:id/list` (member-only, with a view check on the host page
// and every result). null is denied or network failure. Absent on anonymous and template surfaces,
// which render a server snapshot.
export interface ListSource {
  // `depth`: nesting for `:::children`, re-rooted past unviewable intermediates.
  readonly fetch: (name: "tagged" | "children", body: string) => Promise<{ id: string; title: string; depth?: number }[] | null>;
  readonly navigate: (pageId: string) => void;
  readonly emptyLabel: string; // dim edit-surface placeholder (a 0-height read-surface widget shows nothing)
  readonly untitledLabel: string; // fallback text for a result page with no title
}
export const listSource = Facet.define<ListSource | null, ListSource | null>({
  combine: (v) => (v.length ? v[v.length - 1]! : null),
});

// The optional `[label]` on a `:::tagged[...]` / `:::children[...]` open line.
function directiveLabel(openLine: string, name: string): string | null {
  const m = new RegExp(`^\\s*:::+\\s*${name}\\s*\\[([^\\]]*)\\]`).exec(openLine);
  return m && m[1]!.trim() ? m[1]!.trim() : null;
}

// buildLinkList (md-render.ts) serves both the top-level and nested lists.

// Allowlisted https hosts render a sandboxed iframe, others a link. Empty by default: embeds are opt-in.
export const embedAllowlist = Facet.define<readonly string[], readonly string[]>({
  combine: (values) => values[0] ?? [],
});

// Per-URL frameability probe. Without it buildEmbedElement uses the client-side table.
export type EmbedFrameabilityCheck = (url: string) => Promise<"embeddable" | "refused">;
export const embedFrameabilityCheck = Facet.define<EmbedFrameabilityCheck | null, EmbedFrameabilityCheck | null>({
  combine: (values) => (values.length ? values[values.length - 1]! : null),
});

// Title-search picker for `:::embed-page` and page links. Candidates come from GET /search, which is
// view-filtered.
export type PageEmbedPicker = (onPick: (pageId: string | null, title?: string | null) => void) => void;
export const pageEmbedPicker = Facet.define<PageEmbedPicker | null, PageEmbedPicker | null>({
  combine: (vals) => vals.find((v) => v != null) ?? null,
});

// URL dialog for `:::embed-external`. It warns about non-allowlisted hosts but allows saving (they
// render as links). Absent on guest surfaces.
export type EmbedUrlPrompt = (current: string, onSubmit: (url: string | null) => void) => void;
export const embedUrlPrompt = Facet.define<EmbedUrlPrompt | null, EmbedUrlPrompt | null>({
  combine: (vals) => vals.find((v) => v != null) ?? null,
});

// Link dialog: three outcomes, since `url | null` cannot express unlink. Island editors get it too.
export type LinkPromptResult =
  | { action: "confirm"; text: string; url: string }
  | { action: "unlink" }
  | { action: "cancel" };
export type LinkPrompt = (init: { text: string; url: string; existing: boolean }, onDone: (r: LinkPromptResult) => void) => void;
export const linkPrompt = Facet.define<LinkPrompt | null, LinkPrompt | null>({
  combine: (vals) => vals.find((v) => v != null) ?? null,
});

// Tag suggestions from GET /tags/suggest (only tags on viewable pages).
export type TagSuggestSource = (q: string) => Promise<{ tag: string; display: string }[] | null>;
export const tagSuggestSource = Facet.define<TagSuggestSource | null, TagSuggestSource | null>({
  combine: (v) => (v.length ? v[v.length - 1]! : null),
});

// Tag picker for `:::tagged`. Null means cancelled.
export type TagPrompt = (onSubmit: (tag: string | null) => void) => void;
export const tagPrompt = Facet.define<TagPrompt | null, TagPrompt | null>({
  combine: (v) => (v.length ? v[v.length - 1]! : null),
});

// The change that re-targets the embed block at `pos`, or null if `pos` is not that directive, so a
// stale offset cannot write to another block.
export function embedRetargetChange(state: EditorState, pos: number, name: string, value: string): { from: number; to: number; insert: string } | null {
  const d = directiveMacroAt(state, pos);
  if (!d || d.name !== name) return null;
  return { from: d.from, to: d.to, insert: `:::${name}\n${value}\n:::` };
}

// The offset is re-resolved at write time against concurrent edits.
function changeEmbedTarget(view: EditorView, getPos: () => number, name: string): void {
  const write = (value: string) => {
    let ch: { from: number; to: number; insert: string } | null = null;
    try { ch = embedRetargetChange(view.state, getPos(), name, value); } catch { ch = null; }
    if (!ch) { view.focus(); return; }
    // Put the caret at the atom start so embed-page renders selected, and again a frame later so the
    // caret-guard class survives CM's class rebuild.
    const m = findDirectiveMacro(name);
    const atomSel = !!(m?.revealOnCursor && m.atomSelectable);
    const caret = atomSel ? ch.from : ch.from + ch.insert.length;
    view.dispatch({ changes: ch, selection: EditorSelection.cursor(caret), scrollIntoView: true });
    view.focus();
    if (atomSel) requestAnimationFrame(() => { view.focus(); requestAnimationFrame(() => { if (view.dom.isConnected) view.dispatch({ selection: EditorSelection.cursor(Math.min(caret, view.state.doc.length)) }); }); });
  };
  if (name === "embed-page") {
    const picker = view.state.facet(pageEmbedPicker);
    if (!picker) { view.focus(); return; } // picker-less surface: fall back to raw edit (caret-in reveals)
    picker((pageId) => { if (pageId) write(pageId); else view.focus(); });
  } else {
    // URL dialog seeded with the current URL.
    const prompt = view.state.facet(embedUrlPrompt);
    if (!prompt) { view.focus(); return; } // no modal: reveal and edit raw
    let cur = "";
    try { cur = directiveMacroAt(view.state, getPos())?.body.trim() ?? ""; } catch { /* detached → empty seed */ }
    prompt(cur, (url) => { if (url != null && url.trim() !== "") write(url.trim()); else view.focus(); });
  }
}

const ATTACHMENT_REF = /^!\[([^\]]*)\]\(wks-attachment:([^)\s]+)\)$/;

// Image alignment is a query on the URL (`?align=left`). Center is the default and writes none.
type ImageRef = { alt: string; id: string; align: FenceAlign };
function parseImageRef(text: string): ImageRef | null {
  const m = ATTACHMENT_REF.exec(text.trim());
  if (!m) return null;
  const alt = m[1]!, raw = m[2]!;
  const q = raw.indexOf("?");
  if (q === -1) return { alt, id: raw, align: "center" };
  const a = new URLSearchParams(raw.slice(q + 1)).get("align");
  return { alt, id: raw.slice(0, q), align: a === "left" || a === "right" ? a : "center" };
}
// File attachment link. Parsing strips any query on the id.
const ATTACHMENT_LINK_REF = /^\[([^\]]*)\]\(wks-attachment:([^)\s]+)\)$/;
type AttachmentLinkRef = { name: string; id: string };
function parseAttachmentLinkRef(text: string): AttachmentLinkRef | null {
  const m = ATTACHMENT_LINK_REF.exec(text.trim());
  if (!m) return null;
  const raw = m[2]!;
  const q = raw.indexOf("?");
  return { name: m[1]!, id: q === -1 ? raw : raw.slice(0, q) };
}
// The attachment link alone on its line at `pos`, or null.
function attachmentBlockAt(state: EditorState, pos: number): { from: number; to: number; ref: AttachmentLinkRef } | null {
  const line = state.doc.lineAt(pos);
  const ref = parseAttachmentLinkRef(line.text);
  if (!ref) return null;
  const lead = line.text.length - line.text.trimStart().length;
  const from = line.from + lead;
  return { from, to: from + line.text.trim().length, ref };
}

// The image alone on its line at `pos`, or null.
function imageBlockAt(state: EditorState, pos: number): { from: number; to: number; ref: ImageRef } | null {
  const line = state.doc.lineAt(pos);
  const ref = parseImageRef(line.text);
  if (!ref) return null;
  const lead = line.text.length - line.text.trimStart().length;
  const from = line.from + lead;
  return { from, to: from + line.text.trim().length, ref };
}
// Rewrite `?align=`. Center drops it.
export function setImageAlign(view: EditorView, pos: number, align: FenceAlign): void {
  const img = imageBlockAt(view.state, pos);
  if (!img) return;
  const q = align === "center" ? "" : `?align=${align}`;
  const next = `![${img.ref.alt}](wks-attachment:${img.ref.id}${q})`;
  if (next === view.state.doc.sliceString(img.from, img.to)) return;
  view.dispatch({ changes: { from: img.from, to: img.to, insert: next }, userEvent: "input" });
}
// The context menu offers alignment only on a standalone image.
export function imageAlignAt(state: EditorState, pos: number): number | null {
  return imageBlockAt(state, pos) ? state.doc.lineAt(pos).from : null;
}

// src resolves async. A load error (expired URL) re-resolves once.
class ImageWidget extends WidgetType {
  private ro?: ResizeObserver;
  constructor(readonly id: string, readonly alt: string, readonly linked = false) {
    super();
  }
  eq(other: ImageWidget) {
    return other.id === this.id && other.alt === this.alt && other.linked === this.linked;
  }
  toDOM(view: EditorView) {
    const img = document.createElement("img");
    img.className = "cm-lp-image cm-lp-image-inline"; // inline (text on the line) → line-height thumbnail
    img.alt = this.alt;
    const resolve = view.state.facet(imageResolver);
    const load = (refresh: boolean) => {
      void resolve(this.id, { refresh }).then((url) => {
        if (url) img.src = url;
        else loading.failed();
      }, () => loading.failed());
    };
    const loading = imageLoading(img, {
      key: `img-inline:${this.id}`,
      label: macroPlaceholder(i18n.t("palette.image"), "loading"),
      sibling: false,
      failure: { sentence: macroPlaceholder(i18n.t("palette.image"), "unreachable"), retry: { label: i18n.t("common.loadRetry"), run: () => load(true) } },
    });
    let retried = false;
    img.addEventListener("error", () => {
      if (retried) { loading.failed(); return; }
      retried = true;
      load(true); // presigned URL likely expired
    });
    load(false);
    // The thumbnail opens in the viewer, unless the image is inside a link.
    if (!this.linked) {
      const name = () => this.alt || i18n.t("palette.image");
      markFigure(img, { name, refresh: () => resolve(this.id, { refresh: true }) });
      if (view.state.readOnly) { // no room for a button on a line-height thumbnail, so it is the control itself
        img.tabIndex = 0;
        img.setAttribute("role", "button");
        img.setAttribute("aria-label", i18n.t("macro.figure.enlarge", { name: name() }));
      }
    }
    // Images load async, so re-measure to keep lines below in place.
    this.ro = observeBlockResize(view, img);
    return img;
  }
  destroy() {
    this.ro?.disconnect();
    this.ro = undefined;
  }
  ignoreEvent() {
    return false; // clicks pass through so the cursor can enter → reveal raw
  }
}

// Human-readable size for the attachment chip/card (display-only).
function fmtBytes(n: number | null): string {
  if (n == null || !isFinite(n)) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

// Download via a fresh presigned URL; never persisted.
function triggerAttachmentDownload(view: EditorView, id: string): void {
  const r = view.state.facet(attachmentResolver);
  void r.meta(id).then((m) => {
    if (!m) return;
    const a = document.createElement("a");
    a.href = m.downloadUrl;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  });
}

// PDF lightbox with the inline card's containment: an opaque-origin sandboxed iframe running pdf.js on
// bytes from the view-checked route. A new tab would lose a guest's token and the sandbox. It lives on
// <body>, so styles are inline.
function openAttachmentLightbox(view: EditorView, id: string, name: string): void {
  if (document.querySelector("[data-testid=attachment-lightbox]")) return; // one at a time
  const resolver = view.state.facet(attachmentResolver);
  const backdrop = document.createElement("div");
  backdrop.setAttribute("data-testid", "attachment-lightbox");
  backdrop.style.cssText = "position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.6);backdrop-filter:blur(2px)";
  const panel = document.createElement("div");
  panel.style.cssText = "display:flex;flex-direction:column;width:min(900px,92vw);height:min(90dvh,100%);background:var(--panel,#fff);color:var(--fg,#111);border:1px solid var(--border,rgba(128,128,128,.35));border-radius:10px;overflow:hidden;box-shadow:0 10px 40px rgba(0,0,0,.35)";
  const bar = document.createElement("div");
  bar.style.cssText = "display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid var(--border,rgba(128,128,128,.25))";
  const title = document.createElement("span");
  title.style.cssText = "flex:1;display:flex;align-items:center;gap:4px;overflow:hidden;font-weight:500";
  const titleIcon = document.createElement("span");
  titleIcon.style.cssText = "display:inline-flex;flex-shrink:0";
  titleIcon.innerHTML = ICON_ATTACHMENT; // SVG, because the 📎 glyph is a font-dependent colour emoji
  const titleText = document.createElement("span");
  titleText.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0";
  titleText.textContent = name || "attachment";
  title.append(titleIcon, titleText);
  const btnCss = "border:none;background:transparent;cursor:pointer;padding:2px 8px;font-size:1.05em;color:inherit;opacity:.75;border-radius:6px";
  const dl = document.createElement("button");
  dl.type = "button"; dl.style.cssText = btnCss; dl.dataset.tip = "Download"; dl.innerHTML = ICON_DOWNLOAD; // trusted constant SVG
  dl.setAttribute("data-testid", "attachment-lightbox-download");
  const close = document.createElement("button");
  close.type = "button"; close.style.cssText = btnCss; close.dataset.tip = "Close"; close.innerHTML = ICON_CLOSE; // trusted constant SVG
  close.setAttribute("data-testid", "attachment-lightbox-close");
  bar.append(title, dl, close);
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts"); // opaque origin (no allow-same-origin)
  frame.setAttribute("data-testid", "attachment-lightbox-frame");
  frame.title = name || "attachment";
  frame.src = "/pdf-frame.html";
  frame.style.cssText = "flex:1;width:100%;min-height:0;border:none;background:#fff";
  // Covered until the pages are drawn: the frame itself loads long before that.
  const frameHost = document.createElement("div");
  frameHost.style.cssText = "position:relative;flex:1;display:flex;flex-direction:column;min-height:0";
  const cover = loadingBlock({ shape: "rect", label: macroPlaceholder(name || "attachment", "loading") });
  cover.classList.add("wks-loading-cover");
  frameHost.append(frame, cover);
  panel.append(bar, frameHost);
  backdrop.appendChild(panel);

  let onMsg: ((e: MessageEvent) => void) | null = null;
  const teardown = () => {
    if (onMsg) window.removeEventListener("message", onMsg);
    window.removeEventListener("keydown", onKey);
    backdrop.remove();
  };
  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); teardown(); } };
  dl.addEventListener("click", (e) => { e.stopPropagation(); triggerAttachmentDownload(view, id); });
  close.addEventListener("click", (e) => { e.stopPropagation(); teardown(); });
  backdrop.addEventListener("mousedown", (e) => { if (e.target === backdrop) teardown(); }); // click outside the panel closes
  window.addEventListener("keydown", onKey);
  document.body.appendChild(backdrop);

  // Fetch again: the card's buffer was transferred to its frame.
  const failed = () => {
    cover.remove();
    const notice = failedNotice(macroPlaceholder(name || "attachment", "unreachable"), {
      label: i18n.t("common.loadRetry"),
      run: () => { frameHost.append(cover); fetchBytes(); },
    });
    notice.classList.add("wks-failed-cover");
    frameHost.append(notice);
  };
  const fetchBytes = () => {
    void resolver.inlineUrl(id).then(async (url) => {
      if (!backdrop.isConnected) return;
      const bytes = url ? await fetch(url).then((r) => r.arrayBuffer()).catch(() => null) : null;
      if (!backdrop.isConnected) return;
      if (!bytes) { failed(); return; }
      if (onMsg) window.removeEventListener("message", onMsg);
      onMsg = (e: MessageEvent) => {
        if (e.source !== frame.contentWindow) return;
        const type = (e.data as { type?: string })?.type;
        if (type === "pdf-frame:ready") { try { frame.contentWindow?.postMessage(bytes, "*", [bytes]); } catch { /* frame gone */ } }
        else if (type === "pdf-frame:rendered" || type === "pdf-frame:failed") cover.remove();
      };
      window.addEventListener("message", onMsg);
      // A frame that already said it is ready says so again after a reload.
      frame.src = "/pdf-frame.html";
    }, failed);
  };
  fetchBytes();
}

// Inline attachment chip. On the edit surface only the download button is interactive (a click reveals
// raw). On read-only surfaces the chip downloads.
class AttachmentChipWidget extends WidgetType {
  constructor(readonly id: string, readonly name: string) { super(); }
  eq(other: AttachmentChipWidget) { return other.id === this.id && other.name === this.name; }
  toDOM(view: EditorView) {
    const chip = document.createElement("span");
    chip.className = "cm-lp-attachment-chip";
    chip.setAttribute("data-testid", "attachment-chip");
    const label = document.createElement("span");
    label.style.cssText = "display:inline-flex;align-items:center;gap:4px";
    label.innerHTML = ICON_ATTACHMENT; // SVG icon
    const labelText = document.createElement("span");
    labelText.textContent = this.name || "attachment";
    label.appendChild(labelText);
    chip.appendChild(label);
    const size = document.createElement("span");
    size.className = "cm-lp-attachment-size";
    chip.appendChild(size);
    const dl = document.createElement("button");
    dl.type = "button";
    dl.className = "cm-lp-attachment-dl";
    dl.dataset.tip = "Download";
    dl.setAttribute("aria-label", "Download");
    dl.setAttribute("data-testid", "attachment-download");
    dl.innerHTML = ICON_DOWNLOAD; // trusted constant SVG
    dl.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
    dl.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); triggerAttachmentDownload(view, this.id); });
    chip.appendChild(dl);
    void view.state.facet(attachmentResolver).meta(this.id).then((m) => {
      if (m?.sizeBytes != null) size.textContent = ` (${fmtBytes(m.sizeBytes)})`;
    });
    if (view.state.readOnly) {
      // Read surface: any click downloads.
      chip.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); }); // keep CM from taking the click
      chip.addEventListener("click", (e) => {
        if ((e.target as HTMLElement).closest("button")) return; // ⤓ handles itself
        e.preventDefault();
        e.stopPropagation();
        triggerAttachmentDownload(view, this.id);
      });
    }
    return chip;
  }
  ignoreEvent() { return false; } // body clicks pass through (edit surface) → caret enters → raw reveal
}

// Standalone attachment, an atom: a download card, plus the sandboxed viewer for a PDF within the
// inline size cap.
type AtDom = HTMLElement & { __atRo?: ResizeObserver; __atKey?: string; __atPdfMsg?: (e: MessageEvent) => void; __atInlineDone?: boolean };
class AttachmentCardWidget extends WidgetType {
  private ro?: ResizeObserver;
  constructor(readonly id: string, readonly name: string, readonly selected: boolean) { super(); }
  private key() { return `${this.id} ${this.name}`; }
  eq(o: AttachmentCardWidget) { return o.id === this.id && o.name === this.name && o.selected === this.selected; }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div") as AtDom;
    wrap.className = `cm-lp-macro-wrap cm-lp-attachment-wrap ${ATOM_BOX_CLASS}`;
    if (this.selected) wrap.classList.add("cm-lp-atom-sel");
    wrap.setAttribute("data-testid", "attachment-card");

    const card = document.createElement("div");
    card.className = "cm-lp-attachment-card";
    const label = document.createElement("span");
    label.className = "cm-lp-attachment-name";
    label.innerHTML = ICON_ATTACHMENT; // SVG icon
    const labelText = document.createElement("span");
    labelText.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0";
    labelText.textContent = this.name || "attachment";
    label.appendChild(labelText);
    card.appendChild(label);
    const size = document.createElement("span");
    size.className = "cm-lp-attachment-size";
    card.appendChild(size);
    const dl = document.createElement("button");
    dl.type = "button";
    dl.className = "cm-lp-attachment-dl";
    dl.dataset.tip = "Download";
    dl.setAttribute("aria-label", "Download");
    dl.setAttribute("data-testid", "attachment-download");
    dl.innerHTML = ICON_DOWNLOAD; // trusted constant SVG
    // ignoreEvent=true would also swallow keydown and break Escape.
    dl.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
    dl.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); triggerAttachmentDownload(view, this.id); });
    card.appendChild(dl);
    wrap.appendChild(card);

    // On a download card any click downloads, and the preview area opens the lightbox.
    card.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("button")) return; // the ⤓ (or edit) button handles itself
      e.preventDefault();
      triggerAttachmentDownload(view, this.id);
    });

    this.ensureInlineMount(view, wrap, size);

    // Click selects. Raw shows only via Ctrl+Enter or the pill.
    wrap.addEventListener("mousedown", (e) => {
      if (view.state.readOnly || e.button !== 0) return;
      if ((e.target as HTMLElement).closest("button, iframe")) return;
      e.preventDefault();
      view.dispatch({ selection: EditorSelection.cursor(view.posAtDOM(wrap)) });
      view.focus();
    });
    if (!view.state.readOnly) {
      const btnRow = document.createElement("div");
      btnRow.className = "cm-lp-macro-btnrow";
      const reveal = document.createElement("button");
      reveal.type = "button";
      reveal.className = "cm-lp-macro-edit cm-lp-macro-edit-hint";
      reveal.dataset.tip = "Edit this block"; // distinct from the raw pill's "Rich edit this macro"
      reveal.innerHTML = MACRO_EDIT_BUTTON_HTML;
      reveal.setAttribute("data-testid", "macro-edit");
      reveal.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); enterMacroAt(view, view.posAtDOM(wrap), true); });
      btnRow.appendChild(reveal);
      wrap.appendChild(btnRow);
    }
    this.ro = observeBlockResize(view, wrap);
    wrap.__atRo = this.ro;
    wrap.__atKey = this.key();
    return wrap;
  }
  // Resolve meta and mount a PDF's inline frame. Idempotent: updateDOM calls it again until
  // `__atInlineDone`, since the wrap can disconnect mid-flight.
  private ensureInlineMount(view: EditorView, wrap: AtDom, size: HTMLElement) {
    if (wrap.__atInlineDone) return;
    const resolver = view.state.facet(attachmentResolver);
    void resolver.meta(this.id).then((m) => {
      if (!m) return; // couldn't resolve → leave undone so a later updateDOM re-attempts
      if (m.sizeBytes != null && size.textContent === "") size.textContent = ` (${fmtBytes(m.sizeBytes)})`;
      // PDF only. The server enforces kind and size (415/413 → null).
      if (m.inlineKind !== "pdf") { wrap.__atInlineDone = true; return; } // non-inline → done (never re-run)
      if (wrap.querySelector(".cm-lp-attachment-frame")) { wrap.__atInlineDone = true; return; } // already mounted
      // Claim synchronously against double mounts. Reset on failure.
      wrap.__atInlineDone = true;
      const sizeKey = `pdf:${this.id}`;
      const label = macroPlaceholder(this.name || "attachment", "loading");
      // Holds the viewer's place while the bytes download.
      const waiting = loadingBlock({ shape: "rect", label, height: recallSize(sizeKey)?.height });
      waiting.classList.add("wks-loading-pdf");
      wrap.appendChild(waiting);
      // pdf.js in an opaque-origin iframe: `sandbox="allow-scripts"` without `allow-same-origin`, so it
      // cannot reach the app origin, cookies or storage, and PDF JavaScript never runs. The frame cannot read
      // a blob: URL, so the parent transfers the ArrayBuffer.
      void resolver.inlineUrl(this.id).then(async (url) => {
        if (!url) { waiting.remove(); wrap.__atInlineDone = false; return; } // no inline route → allow a retry
        // Don't revoke `url`: the resolver caches and reuses it.
        const bytes = await fetch(url).then((r) => r.arrayBuffer()).catch(() => null);
        if (!bytes) { waiting.remove(); wrap.__atInlineDone = false; return; }
        if (wrap.querySelector(".cm-lp-attachment-frame")) { waiting.remove(); return; } // a concurrent mount already won
        // No `!wrap.isConnected` abort: publish briefly detaches the reused DOM, and aborting would drop the
        // mount. destroy() removes the listener.
        const frame = document.createElement("iframe");
        frame.setAttribute("sandbox", "allow-scripts"); // opaque origin (no allow-same-origin)
        frame.className = "cm-lp-attachment-frame";
        frame.title = this.name || "attachment";
        frame.setAttribute("data-testid", "attachment-inline-frame");
        frame.src = "/pdf-frame.html";
        // The frame loads before it has drawn anything, so it is covered until the pages are in.
        const cover = loadingBlock({ shape: "rect", label });
        cover.classList.add("wks-loading-cover");
        const uncover = () => { clearTimeout(giveUp); cover.remove(); };
        const giveUp = setTimeout(uncover, 30_000);
        // Send the bytes once the frame is ready.
        const onMsg = (e: MessageEvent) => {
          if (e.source !== frame.contentWindow) return;
          const d = e.data as { type?: string; height?: number };
          if (d?.type === "pdf-frame:ready") { try { frame.contentWindow?.postMessage(bytes, "*", [bytes]); } catch { /* frame gone */ } }
          else if (d?.type === "pdf-frame:rendered" && typeof d.height === "number") {
            frame.style.height = `${Math.min(d.height + 4, 800)}px`;
            rememberSize(sizeKey, { width: frame.offsetWidth, height: Math.min(d.height + 4, 800) });
            uncover();
          }
          else if (d?.type === "pdf-frame:failed") uncover(); // the frame shows its own message
        };
        window.addEventListener("message", onMsg);
        wrap.__atPdfMsg = onMsg; // removed in destroy()
        // The iframe swallows pointer events, so an overlay captures the expand click.
        const frameBox = document.createElement("div");
        frameBox.className = "cm-lp-attachment-framebox";
        frameBox.appendChild(frame);
        const expand = document.createElement("div");
        expand.className = "cm-lp-attachment-expand";
        expand.setAttribute("data-testid", "attachment-expand");
        expand.dataset.tip = "Open";
        const hint = document.createElement("span");
        hint.className = "cm-lp-attachment-expand-hint";
        hint.innerHTML = ICON_EXPAND; // trusted constant SVG
        expand.appendChild(hint);
        expand.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
        expand.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); openAttachmentLightbox(view, this.id, this.name); });
        frameBox.appendChild(expand);
        frameBox.appendChild(cover);
        waiting.remove();
        wrap.appendChild(frameBox);
      });
    });
  }
  // A selection change must not rebuild: it would reload the PDF frame.
  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    if ((dom as AtDom).__atKey !== this.key()) return false;
    this.ro = (dom as AtDom).__atRo;
    dom.classList.toggle("cm-lp-atom-sel", this.selected);
    // Re-run an aborted mount.
    const size = dom.querySelector<HTMLElement>(".cm-lp-attachment-size");
    if (size) this.ensureInlineMount(view, dom as AtDom, size);
    return true;
  }
  destroy(dom: HTMLElement) {
    (dom as AtDom).__atRo?.disconnect();
    const h = (dom as AtDom).__atPdfMsg; // drop the frame's postMessage listener
    if (h) window.removeEventListener("message", h);
  }
  ignoreEvent() { return false; }
}

// Standalone image, an atom like a diagram: a click selects, raw only via Ctrl+Enter or the pill.
// Inline images keep ImageWidget and reveal on cursor.
type SiDom = HTMLElement & { __siRo?: ResizeObserver; __siKey?: string };
class StandaloneImageWidget extends WidgetType {
  private ro?: ResizeObserver;
  constructor(readonly id: string, readonly alt: string, readonly align: FenceAlign, readonly selected: boolean) {
    super();
  }
  // `align` is not in the reuse key: a rebuild would reload the <img> and lose the scroll position.
  private key() { return `${this.id}\x00${this.alt}`; }
  eq(o: StandaloneImageWidget) { return o.id === this.id && o.alt === this.alt && o.align === this.align && o.selected === this.selected; }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div") as SiDom;
    wrap.className = `cm-lp-macro-wrap cm-lp-image-wrap cm-lp-atom-body ${ATOM_BOX_CLASS}`; // image = atom, no I-beam
    wrap.classList.add(`cm-lp-align-${this.align}`); // center default. It drives text-align (same as diagrams).
    if (this.selected) wrap.classList.add("cm-lp-atom-sel");
    const img = document.createElement("img");
    img.className = "cm-lp-image";
    img.alt = this.alt;
    img.setAttribute("data-testid", "macro-image");
    const resolve = view.state.facet(imageResolver);
    // Becomes a figure once the bytes load. A broken image has nothing to enlarge.
    const box = document.createElement("div");
    box.appendChild(img);
    const load = (refresh: boolean) => { void resolve(this.id, { refresh }).then((url) => { if (url) img.src = url; else loading.failed(); }, () => loading.failed()); };
    const loading = imageLoading(img, {
      key: `img:${this.id}`,
      label: macroPlaceholder(i18n.t("palette.image"), "loading"),
      sibling: true,
      failure: { sentence: macroPlaceholder(i18n.t("palette.image"), "unreachable"), retry: { label: i18n.t("common.loadRetry"), run: () => load(true) } },
    });
    let retried = false;
    img.addEventListener("error", () => { if (retried) { loading.failed(); return; } retried = true; load(true); });
    load(false);
    img.addEventListener("load", () => markFigure(box, {
      name: () => this.alt || i18n.t("palette.image"),
      refresh: () => resolve(this.id, { refresh: true }),
    }));
    wrap.appendChild(box);
    // A click selects. The pill or Ctrl+Enter shows raw.
    wrap.addEventListener("mousedown", (e) => {
      if (view.state.readOnly || e.button !== 0) return; // left-click selects. Right-click opens the context menu.
      e.preventDefault();
      view.dispatch({ selection: EditorSelection.cursor(view.posAtDOM(wrap)) });
      view.focus();
    });
    if (!view.state.readOnly) {
      const btnRow = document.createElement("div");
      btnRow.className = "cm-lp-macro-btnrow";
      // No rich editor for images, so the pill shows raw.
      const reveal = document.createElement("button");
      reveal.type = "button";
      reveal.className = "cm-lp-macro-edit cm-lp-macro-edit-hint";
      reveal.dataset.tip = "Edit this block"; // distinct from the raw pill's "Rich edit this macro"
      reveal.innerHTML = MACRO_EDIT_BUTTON_HTML;
      reveal.setAttribute("data-testid", "macro-edit");
      reveal.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); enterMacroAt(view, view.posAtDOM(wrap), true); });
      btnRow.appendChild(reveal);
      // Align control (writes `?align=`).
      btnRow.appendChild(makeAlignSegment(this.align, (a) => setImageAlign(view, view.posAtDOM(wrap), a)));
      wrap.appendChild(btnRow);
    }
    this.ro = observeBlockResize(view, wrap); // the skeleton's height as well as the image's
    wrap.__siRo = this.ro;
    wrap.__siKey = this.key();
    return wrap;
  }
  // Only `selected` differs: keep the DOM.
  updateDOM(dom: HTMLElement): boolean {
    if ((dom as SiDom).__siKey !== this.key()) return false;
    this.ro = (dom as SiDom).__siRo;
    dom.classList.toggle("cm-lp-atom-sel", this.selected);
    // Apply align in place.
    for (const a of ["left", "center", "right"] as const) dom.classList.toggle(`cm-lp-align-${a}`, a === this.align);
    const seg = dom.querySelector<HTMLElement>(".cm-lp-align-seg"); // update the segment's active side
    if (seg) updateAlignSegment(seg, this.align);
    return true;
  }
  destroy(dom: HTMLElement) { (dom as SiDom).__siRo?.disconnect(); }
  ignoreEvent() { return false; }
}

// Destination of `[text](dest "title")`. Only http(s), mailto and relative URLs pass, so a link can
// never run script.
export function linkHref(src: string): string | null {
  // Skip images in the label, or `[![alt](wks-attachment:id)](https://…)` takes the image's ref.
  const m = /\]\(\s*(<[^>]*>|[^)\s]+)/.exec(src.replace(/!\[[^\]]*\]\([^)]*\)/g, ""));
  if (!m) return null;
  let u = m[1]!.trim();
  if (u.startsWith("<") && u.endsWith(">")) u = u.slice(1, -1);
  if (!u) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(u);
  if (scheme) {
    const s = scheme[1]!.toLowerCase();
    if (s !== "http" && s !== "https" && s !== "mailto") return null;
  }
  return u;
}

// GFM table as <table>. Cells use textContent, never innerHTML. The cursor inside reveals the source.
class TableWidget extends WidgetType {
  private ro?: ResizeObserver;
  constructor(readonly source: string) {
    super();
  }
  eq(other: TableWidget) {
    return other.source === this.source;
  }
  get estimatedHeight() { return pipeTableHeight(this.source); }
  toDOM(view: EditorView) {
    // A <button> cannot be a child of <table>; the wrap is the widget root and resize target.
    const wrap = document.createElement("div");
    wrap.className = `cm-lp-table-wrap ${ATOM_BOX_CLASS}`;
    const table = document.createElement("table");
    table.className = "cm-lp-table";
    // In Live a click puts the caret in the table (raw rows) and Ctrl+Enter opens the rich editor. Other
    // modes open it directly.
    table.addEventListener("mousedown", (e) => {
      if (view.state.readOnly) return;
      if (view.state.facet(displayMode) === "live") {
        e.preventDefault();
        view.dispatch({ selection: EditorSelection.cursor(view.posAtDOM(wrap)) }); // caret in → reveal raw rows
        view.focus();
        return;
      }
      if (openTableEditing(view, view.posAtDOM(wrap))) e.preventDefault();
    });
    const thead = document.createElement("thead");
    const tbody = document.createElement("tbody");
    let inBody = false;
    let aligns: ReturnType<typeof delimiterAligns> = null;
    for (const line of this.source.split("\n")) {
      if (!line.trim()) continue;
      const cells = splitPipeRow(line);
      const delim = delimiterAligns(cells);
      if (delim) { inBody = true; aligns ??= delim; continue; } // the |---|---| separator
      const tr = document.createElement("tr");
      for (const c of cells) {
        const cell = document.createElement(inBody ? "td" : "th");
        // Inline markdown only (em/strong/s/code/a), as in the island and :::table.
        renderCellInline(cell, c);
        tr.appendChild(cell);
      }
      (inBody ? tbody : thead).appendChild(tr);
    }
    // As in the table editor.
    for (const tr of [...Array.from(thead.children), ...Array.from(tbody.children)]) {
      Array.from(tr.children).forEach((cell, i) => { const a = aligns?.[i]; if (a) (cell as HTMLElement).style.textAlign = a; });
    }
    if (thead.childNodes.length) table.appendChild(thead);
    if (tbody.childNodes.length) table.appendChild(tbody);
    // Scroll in an inner box held to the line width: overflow on the fit-content wrap would stretch
    // `.cm-content`. The wrap must not clip, because it anchors the floating chrome.
    markTableFit(table); // the table wraps to fit first, and only then scrolls in the box
    wrap.appendChild(tableScrollBox(table));
    // The rich-editor pill belongs to the raw state (TableRawRichuiPill). Editable surfaces get the align
    // segment. A pipe table is always left-aligned, so center/right promotes it to `:::table`.
    if (!view.state.readOnly) {
      const btnRow = document.createElement("div");
      btnRow.className = "cm-lp-macro-btnrow";
      btnRow.appendChild(makeAlignSegment("left", (a) => setTableAlign(view, view.posAtDOM(wrap), a)));
      wrap.appendChild(btnRow);
    }
    // Re-measure on late height changes.
    this.ro = observeBlockResize(view, wrap);
    return wrap;
  }
  destroy() {
    this.ro?.disconnect();
    this.ro = undefined;
  }
  ignoreEvent() {
    return false; // let clicks through so the cursor can enter (→ reveal raw)
  }
}

// Pill on a macro's raw-editing state in Live: shows Ctrl+Enter and opens the rich editor on click.
// Floated above the first revealed line.
class MacroRawRichuiPill extends WidgetType {
  constructor(readonly pos: number, readonly enter: (view: EditorView, pos: number) => void, readonly testid: string) {
    super();
  }
  eq(o: MacroRawRichuiPill) {
    return o.pos === this.pos && o.enter === this.enter && o.testid === this.testid;
  }
  toDOM(view: EditorView) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cm-lp-macro-edit cm-lp-macro-richui-raw";
    btn.dataset.tip = "Rich edit this macro (Ctrl+Enter)";
    btn.innerHTML = MACRO_RAW_PILL_HTML;
    btn.setAttribute("data-testid", this.testid);
    // preventDefault so the caret is not also placed, and stopPropagation so the line does not see it.
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.enter(view, this.pos);
    });
    return btn;
  }
  ignoreEvent() {
    return true;
  }
}
// The first revealed line is the pill's positioning context.
const macroRawLead = Decoration.line({ attributes: { class: "cm-lp-macro-raw" } });
// The pill shows while the block is hovered or the caret is on its head line.
const macroRawZone = Decoration.line({ attributes: { class: "cm-lp-macro-raw-zone" } });
const macroRawHead = Decoration.line({ attributes: { class: "cm-lp-macro-raw-head" } });
function addRawPillContext(ctx: { add(d: Decoration, pos: number): void; state: EditorState }, from: number, to: number) {
  const doc = ctx.state.doc;
  const firstLine = doc.lineAt(from);
  const lastLine = doc.lineAt(Math.min(to, doc.length));
  ctx.add(macroRawLead, firstLine.from);
  const h = ctx.state.selection.main.head;
  if (h >= firstLine.from && h <= firstLine.to) ctx.add(macroRawHead, firstLine.from);
  for (let n = firstLine.number + 1; n <= lastLine.number; n++) ctx.add(macroRawZone, doc.line(n).from);
}

// In-table editing: a render-active table is a live editor in place of the static widget.
// contenteditable=false with ignoreEvent keeps the block atomic so CM does not steal the cell's focus.
// Commits are one Y.Text edit, with pipe ⟷ :::table auto-demotion. updateDOM re-renders in place,
// because a recreated widget flashes the grid and makes a column resize jump.
interface TableDom extends HTMLDivElement { __tableCtrl?: InlineController; __tableRo?: ResizeObserver }
class EditableTableWidget extends WidgetType {
  constructor(readonly from: number, readonly to: number, readonly source: string) {
    super();
  }
  eq(o: EditableTableWidget) {
    return o.from === this.from && o.to === this.to && o.source === this.source;
  }
  private mountInto(dom: TableDom, view: EditorView) {
    dom.__tableCtrl?.destroy();
    dom.replaceChildren(); // mount appends
    dom.__tableCtrl = tableInlineEditor.mount(dom, makeInnerEditHost(view, this.from, this.to, tableTier));
    // The whole-table align segment stays while editing. Re-append it since mount() cleared the wrap.
    if (!view.state.readOnly) {
      const btnRow = document.createElement("div");
      btnRow.className = "cm-lp-macro-btnrow";
      btnRow.appendChild(makeAlignSegment(tableAlignOf(this.source), (a) => setTableAlign(view, this.from, a)));
      dom.appendChild(btnRow);
    }
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div") as TableDom;
    // Keeps the block atomic.
    wrap.contentEditable = "false";
    this.mountInto(wrap, view);
    wrap.__tableRo = observeBlockResize(view, wrap);
    return wrap;
  }
  // Re-render in place on a commit.
  updateDOM(dom: HTMLElement, view: EditorView) {
    this.mountInto(dom as TableDom, view);
    return true;
  }
  destroy(dom: HTMLElement) {
    const d = dom as TableDom;
    d.__tableCtrl?.destroy();
    d.__tableCtrl = undefined;
    d.__tableRo?.disconnect();
    d.__tableRo = undefined;
  }
  ignoreEvent() {
    return true; // the inline editor owns events
  }
}

// The change for an editUI `save(newBody)`: re-fence, demote to the lowest level, replace the block.
// Pure, for unit tests.
export function editUISaveChange(from: number, to: number, wrapSource: (body: string) => string, tier: MacroTier | undefined, newBody: string): { from: number; to: number; insert: string } {
  let src = asMacroSource(wrapSource(newBody));
  if (tier) src = autoDemote(tier, src);
  return { from, to, insert: src };
}

interface EditUIDom extends HTMLDivElement { __editUICtrl?: EditUIController; __editUIRo?: ResizeObserver }
// Generic inline editUI host: mounts the macro's editor and turns `save(newBody)` into one replace of
// the block. The macro sees {theme} + save only. The inner caret is kept across a widget rebuild: read
// before updateDOM rebuilds, or stashed at teardown (keyed by block start, timestamped) on replace.
const caretStash = new Map<number, { head: number; at: number }>();
const CARET_STASH_MS = 2000;

// CodeMirror uses one of two property names.
function innerViewOf(dom: HTMLElement): EditorView | null {
  const el = dom.querySelector(".cm-content") as { cmView?: { view?: EditorView }; cmTile?: { view?: EditorView } } | null;
  return el?.cmView?.view ?? el?.cmTile?.view ?? null;
}

function innerCaretOf(dom: HTMLElement): number | null {
  try {
    const view = innerViewOf(dom);
    const h = view ? view.state.selection.main.head : null;
    return h;
  } catch { return null }
}
// The inner editor can appear a few frames late.
function restoreInnerCaretSoon(dom: HTMLElement, head: number, tries = 8): void {
  if (!innerViewOf(dom)) {
    if (tries > 0) requestAnimationFrame(() => restoreInnerCaretSoon(dom, head, tries - 1));
    return;
  }
  restoreInnerCaret(dom, head);
}

function restoreInnerCaret(dom: HTMLElement, head: number): void {
  try {
    const view = innerViewOf(dom);
    if (!view) return;
    // The body may have merged a peer's edits, so clamp.
    const at = Math.max(0, Math.min(head, view.state.doc.length));
    view.dispatch({ selection: { anchor: at, head: at } });
  } catch { /* surface went away: nothing to restore into */ }
}

// Tab cycles inside the panel so all fields stay keyboard-reachable. `[contenteditable="true"]` is
// CM's contentDOM.
const EDITUI_FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

export class EditableEditUIWidget extends WidgetType {
  // `diagramLang` is set for host-rendered fences. It is part of eq() because `source` is only the body,
  // so retagging ```plantuml to ```mermaid would otherwise reuse the wrong renderer.
  constructor(readonly from: number, readonly to: number, readonly source: string, readonly editUI: EditUI, readonly wrapSource: (body: string) => string, readonly theme: MacroTheme, readonly tier?: MacroTier, readonly caretOutOnExit = false, readonly diagramLang?: string) { super(); }
  eq(o: EditableEditUIWidget) { return o.from === this.from && o.to === this.to && o.source === this.source && o.editUI === this.editUI && o.theme === this.theme && o.caretOutOnExit === this.caretOutOnExit && o.diagramLang === this.diagramLang; }
  private mountInto(dom: EditUIDom, view: EditorView) {
    const keptCaret = innerCaretOf(dom); // survive the rebuild (see innerCaretOf)
    if (keptCaret != null) caretStash.set(this.from, { head: keptCaret, at: Date.now() });
    dom.__editUICtrl?.destroy();
    dom.replaceChildren();
    const save = (newBody: MacroSource) => {
      // Use the live range from macroRenderActiveField: under co-edit a peer's edit moves the block, and
      // replacing the captured range would duplicate the fence and lose the body.
      const live = view.state.field(macroRenderActiveField, false);
      // A peer's flush collapses the mapped range. Inserting at from === to would duplicate the fence.
      if (live && live.to <= live.from) { view.focus(); return }
      // Fall back to the captured range only if it still reads what this widget was built from.
      if (!live) {
        const capped = view.state.doc.sliceString(this.from, Math.min(this.to, view.state.doc.length));
        if (capped !== this.wrapSource(this.source)) { view.focus(); return }
      }
      // Clamp to this widget's extent so an enclosing block is not replaced.
      const from = live ? Math.max(live.from, Math.min(this.from, live.to)) : this.from;
      const to = live ? Math.min(live.to, view.state.doc.length) : this.to;
      const ch = editUISaveChange(from, to, this.wrapSource, this.tier, newBody);
      // Skip a no-op write. No view.focus(): this runs on an ordinary blur and would override the browser's
      // focus move.
      if (view.state.doc.sliceString(ch.from, Math.min(ch.to, view.state.doc.length)) === ch.insert) { return }
      // A minimal diff keeps a peer's caret and open panel intact.
      const cur = view.state.doc.sliceString(ch.from, Math.min(ch.to, view.state.doc.length));
      const min = minimalChange(cur, ch.insert, ch.from);
      view.dispatch({ changes: min, effects: setMacroRenderActive.of({ from: ch.from, to: ch.from + ch.insert.length }) });
      // No view.focus() here either: the rebuilt widget focuses its own surface and would lose that race.
    };
    // vim state goes in editEnv, so mermaid/plantuml source panes follow the keymap setting.
    dom.__editUICtrl = this.editUI.mount(dom, asMacroSource(this.source), { theme: this.theme }, save, {
      vim: view.state.facet(vimEnabled),
      // The macro gets a surface handle (never an EditorView), so vim, palette and completion match the page.
      mountSurface: (opts) => this.mountCoEditSurface(view, opts),
      // Diagram preview bound to this lang and theme. Without it the macro previews source.
      ...(this.diagramLang && HOST_RENDERABLE.has(this.diagramLang) && view.state.facet(diagramRenderer) !== noopDiagramRenderer
        ? { renderDiagram: (src: MacroSource) => view.state.facet(diagramRenderer)(this.diagramLang!, src, this.theme) }
        : {}),
    });
    // Restore the caret on the fresh surface. It is deferred because the inner editor may not exist yet.
    const stashed = caretStash.get(this.from);
    const restoreTo = keptCaret ?? (stashed && Date.now() - stashed.at < CARET_STASH_MS ? stashed.head : null);
    if (restoreTo != null) {
      caretStash.delete(this.from);
      queueMicrotask(() => restoreInnerCaretSoon(dom, restoreTo));
    }
    // mountInto's replaceChildren() removes Done.
    const done = document.createElement("button");
    done.type = "button";
    done.className = "cm-lp-editui-done";
    done.textContent = "Done";
    done.setAttribute("data-testid", "editui-done");
    // On Enter/Space a button fires click and no mousedown, so listen to both behind one flag.
    let exited = false;
    const doExit = () => { if (exited) return; exited = true; this.exit(dom, view); };
    done.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); doExit(); });
    done.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); doExit(); });
    dom.appendChild(done);
  }
  // ignoreEvent() is true, so the editor's Escape never fires and a textarea editUI needs its own exit:
  // blur (commit), then clear render-active.
  private exit(dom: EditUIDom, view: EditorView, viaEscape = false) {
    const focused = dom.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
    focused?.blur(); // blur commits through save()
    // A fence shows source under the caret, so put it on the line after the block. With vim, return to
    // the block that was entered so the next j/k/dd acts there.
    if (this.caretOutOnExit && viaEscape && view.state.facet(vimEnabled)) {
      const active = view.state.field(macroRenderActiveField, false);
      const start = Math.min(active ? active.from : this.from, view.state.doc.length);
      view.dispatch({ selection: EditorSelection.cursor(view.state.doc.lineAt(start).from), effects: setMacroRenderActive.of(null) });
    } else if (this.caretOutOnExit) {
      const doc = view.state.doc;
      const active = view.state.field(macroRenderActiveField, false);
      const end = Math.min(active ? active.to : this.to, doc.length);
      const endLine = doc.lineAt(end);
      const after = endLine.number < doc.lines ? doc.line(endLine.number + 1).from : endLine.to;
      view.dispatch({ selection: EditorSelection.cursor(after), effects: setMacroRenderActive.of(null) });
    } else {
      view.dispatch({ effects: setMacroRenderActive.of(null) });
    }
    view.focus();
  }
  // Co-edit surface: with coEditHost, a proxy over a swappable inner surface. At 2+ occupants
  // IslandCoEditController swaps in a shared ephemeral one, and back again when they leave, flushing the
  // merged body. A lone editor never starts it.
  private mountCoEditSurface(view: EditorView, opts: HostSurfaceOptions): HostSurfaceHandle {
    const coHost = view.state.facet(coEditHost);
    if (!coHost) return mountHostSurface(view, opts); // no collab host → the plain private-doc surface
    const anchor = String(this.from);
    // Suppress commits during a swap: destroying the old surface blurs it, which would tear the island
    // down or write an empty body before the peer's seed arrives. Only during the swap, since the
    // diagram Escape exit relies on the blur commit.
    let swapping = false;
    const surfaceOpts: HostSurfaceOptions = { ...opts, onCommit: (v) => { if (!swapping) opts.onCommit?.(v) } };
    let inner = mountHostSurface(view, surfaceOpts);
    let destroying = false;
    const swap = (collab?: { text: Y.Text; awareness: unknown }, initial?: string) => {
      if (destroying) return;
      swapping = true;
      // Carry the caret across the swap.
      const keptCaret = inner.caret();
      try {
        inner.destroy(); // teardown blur must not commit
        inner = mountHostSurface(view, { ...surfaceOpts, doc: asMacroSource(initial ?? opts.doc) }, collab);
      } finally {
        swapping = false; // the blur handler commits inline
      }
      inner.focus();
      inner.restoreCaret(keptCaret);
    };
    // Snapshot at construction (see guestSurfaceFacet).
    const isGuestSurface = view.state.facet(guestSurfaceFacet);
    const ctrl = new IslandCoEditController({
      awareness: coHost.awareness,
      anchor,
      fenceText: () => inner.getValue(),
      connect: () => coHost.connect(anchor),
      onBind: (session) => swap({ text: ephemeralBody(session.doc), awareness: session.awareness }),
      // The room opens by itself when a second person arrives, so a refusal needs a visible toast.
      onAuthFailed: (reason) => {
        const notice = islandCapacityNotice(reason, isGuestSurface);
        if (!notice) return;
        // Keyed per anchor, so retries update one persistent toast.
        notify.persistent(`island-capacity:${anchor}`, i18n.t(notice.titleKey), i18n.t(notice.bodyKey));
      },
      onUnbind: (flushed) => {
        // Flush the merged body only if it changed. Deferred: onUnbind can fire inside destroy/updateDOM during
        // an outer dispatch, where a nested dispatch throws and loses the body. If the field is gone, the exit
        // already committed on blur, and writing the old range again would duplicate the fence.
        if (flushed !== String(this.source)) {
          queueMicrotask(() => {
            try {
              if (!view.state.field(macroRenderActiveField, false)) return; // exited → already committed
              opts.onCommit?.(asMacroSource(flushed));
            } catch { /* outer view gone */ }
          });
        }
        swap(undefined, flushed); // a now-lone editor keeps editing
      },
    });
    return {
      getValue: () => inner.getValue(),
      focus: () => inner.focus(),
      inVimInsert: () => inner.inVimInsert(),
      destroy: () => { destroying = true; ctrl.dispose(); inner.destroy(); },
    };
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div") as EditUIDom;
    wrap.className = "cm-lp-editui-wrap"; // position:relative anchors the Done button
    wrap.contentEditable = "false"; // atom root
    this.mountInto(wrap, view);
    // Escape exits. Capture on the wrap so it survives replaceChildren. A vim pane in insert mode
    // (handlesEscape()) gets it first.
    wrap.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (wrap.__editUICtrl?.handlesEscape?.()) return; // vim insert → let the nested CM6 handle it
      e.preventDefault(); e.stopPropagation(); this.exit(wrap, view, true);
    }, true);
    // Tab wraps within the panel. Queried per keydown because callout type chips replace themselves.
    wrap.addEventListener("keydown", (e) => {
      if (e.key !== "Tab") return;
      const focusables = Array.from(wrap.querySelectorAll<HTMLElement>(EDITUI_FOCUSABLE));
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }, true);
    wrap.__editUIRo = observeBlockResize(view, wrap);
    return wrap;
  }
  updateDOM(dom: HTMLElement, view: EditorView) { this.mountInto(dom as EditUIDom, view); return true; }
  destroy(dom: HTMLElement) {
    // Stash the caret for a replacing widget.
    const head = innerCaretOf(dom);
    if (head != null) caretStash.set(this.from, { head, at: Date.now() });
    const d = dom as EditUIDom; d.__editUICtrl?.destroy(); d.__editUICtrl = undefined; d.__editUIRo?.disconnect(); d.__editUIRo = undefined;
  }
  ignoreEvent() { return true; }
}

// Whether a fold covers [from, to). A folded macro renders nothing.
function isFolded(state: EditorState, from: number, to: number): boolean {
  let folded = false;
  foldedRanges(state).between(from, to, () => { folded = true; });
  return folded;
}

// Renders a macro via the registry's liveRender, which returns display DOM only and never sees the
// editor, doc or Yjs (trust boundary). foldable applies to fences only.
type RenderableMacro = { liveRender: (body: string, ctx: { theme: MacroTheme }) => HTMLElement; richEditUI?: import("../macros/registry").RichEditUI; editUI?: import("../macros/registry").EditUI };

// Host hooks for nested renders, installed for every body render so a nested macro resolves like a
// top-level one.
function withNestedMacroHosts<T>(view: EditorView, theme: MacroTheme, fn: () => T): T {
  const resolveNested = view.state.facet(transcludeResolver);
  const renderNestedDiagram = view.state.facet(diagramRenderer);
  return withEmbedHost(
    {
      build: (url: string) => buildEmbedElement(url, view.state.facet(embedAllowlist), {
        checkFrameability: view.state.facet(embedFrameabilityCheck) ?? undefined,
        onMeasure: () => view.requestMeasure(),
      }),
    },
    () => withDiagramHost(
      renderNestedDiagram === noopDiagramRenderer
        ? null
        : {
            handles: (lang: string) => HOST_RENDERABLE.has(lang),
            render: (lang: string, source: string) => renderNestedDiagram(lang, source as MacroSource, theme),
          },
      () => withTranscludeHost(
        resolveNested === noopTranscludeResolver
          ? null
          : { resolve: resolveNested, deniedLabel: deniedEmbedLabel() },
        () => withListHost(view.state.facet(listSource), fn),
      ),
    ),
  );
}
// Lucide pencil (trusted constant).
const MACRO_EDIT_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/></svg>';
// Edit button face: icon plus "Ctrl+↵".
const MACRO_EDIT_BUTTON_HTML = MACRO_EDIT_ICON + '<span class="cm-lp-macro-richui-key">Ctrl+↵</span>';
// Different icon from the pencil: the raw pill sits in the same corner.
const MACRO_SOURCE_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/></svg>';
const MACRO_RAW_PILL_HTML = MACRO_SOURCE_ICON + '<span class="cm-lp-macro-richui-key">Ctrl+↵</span>';
// Lucide copy/check for the copy button.
//
// columns/tabs add and remove: one Y.Text edit. A child uses one colon fewer than its container.
function containerChildColons(view: EditorView, d: { from: number }): string {
  const open = parseDirectiveOpen(view.state.doc.lineAt(d.from).text);
  return ":".repeat(Math.max(3, (open?.colons ?? 4) - 1));
}
function addLayoutItem(view: EditorView, pos: number, childName: "column" | "tab"): void {
  const d = directiveMacroAt(view.state, pos);
  if (!d || (d.name !== "columns" && d.name !== "tabs")) return;
  const colons = containerChildColons(view, d);
  const label = childName === "tab" ? "[Tab]" : "";
  const closeLine = view.state.doc.lineAt(Math.min(d.to, view.state.doc.length)); // the closing container fence line
  // No scrollIntoView: the caret did not move.
  view.dispatch({ changes: { from: closeLine.from, insert: `${colons}${childName}${label}\n\n${colons}\n` }, userEvent: "input.insert" });
}
// Never removes the last item.
function removeLayoutItemAt(view: EditorView, pos: number, childName: "column" | "tab", index: number): void {
  const d = directiveMacroAt(view.state, pos);
  if (!d) return;
  const items = resolveDirectiveRanges(view.state.doc.toString()).filter((r) => r.name === childName && r.from >= d.from && r.to <= d.to);
  if (items.length <= 1) return;
  const it = items[index];
  if (!it) return;
  const fromLine = view.state.doc.lineAt(it.from);
  const toLine = view.state.doc.lineAt(Math.min(it.to, view.state.doc.length));
  view.dispatch({ changes: { from: fromLine.from, to: Math.min(toLine.to + 1, view.state.doc.length) }, userEvent: "delete" });
}

// Brackets and newlines are stripped. An empty result keeps the old label.
function renameTabAt(view: EditorView, pos: number, index: number, label: string): void {
  const d = directiveMacroAt(view.state, pos);
  if (!d || d.name !== "tabs") return;
  const items = resolveDirectiveRanges(view.state.doc.toString()).filter((r) => r.name === "tab" && r.from >= d.from && r.to <= d.to);
  const it = items[index];
  if (!it) return;
  const line = view.state.doc.lineAt(it.from);
  const m = /^(\s*:+tab)(\[[^\]]*\])?/.exec(line.text);
  if (!m) return;
  const safe = label.replace(/[[\]\n]/g, "").trim();
  if (!safe) return;
  const next = `${m[1]}[${safe}]`;
  if (next === m[0]) return;
  view.dispatch({ changes: { from: line.from, to: line.from + m[0].length, insert: next }, userEvent: "input" });
}

// Inline tab rename. The input stops mousedown and keydown so keys never reach CM/vim.
function startTabRename(view: EditorView, wrap: HTMLElement, cell: HTMLElement, index: number): void {
  if (cell.querySelector(".cm-lp-tab-rename-input")) return; // already renaming
  const textNode = Array.from(cell.childNodes).find((n) => n.nodeType === Node.TEXT_NODE) as Text | undefined;
  const old = (textNode?.textContent ?? cell.textContent ?? "").trim();
  const input = document.createElement("input");
  input.type = "text";
  input.value = old;
  input.className = "cm-lp-tab-rename-input";
  input.setAttribute("data-testid", "tab-rename-input");
  input.size = Math.max(old.length, 3);
  let done = false;
  const finish = (commit: boolean) => {
    if (done) return;
    done = true;
    const value = input.value;
    input.remove();
    if (textNode) cell.insertBefore(textNode, cell.firstChild);
    if (commit && value.trim() && value.trim() !== old) renameTabAt(view, view.posAtDOM(wrap), index, value);
  };
  input.addEventListener("mousedown", (e) => e.stopPropagation());
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  });
  input.addEventListener("blur", () => finish(true));
  textNode?.remove();
  cell.insertBefore(input, cell.firstChild);
  setTimeout(() => { input.focus(); input.select(); }, 0);
}

// Set a diagram fence's `align=` (center drops it). Resolved via macroFenceAt because posAtDOM lands on
// the closing fence for a block atom.
export function setDiagramAlign(view: EditorView, pos: number, align: FenceAlign): void {
  const f = macroFenceAt(view.state, pos);
  if (!f) return;
  const line = view.state.doc.lineAt(f.from);
  const m = /^(\s*)([`~]{3,})(.*)$/.exec(line.text);
  if (!m) return;
  const info = parseFenceInfo(m[3]!);
  if (!isDiagramFence(info.lang)) return;
  info.align = align;
  const next = `${m[1]}${m[2]}${serializeFenceInfo(info)}`;
  if (next === line.text) return;
  view.dispatch({ changes: { from: line.from, to: line.to, insert: next }, userEvent: "input" });
}
// Opening offset of the diagram fence at `pos`, or null.
export function diagramFenceAt(state: EditorState, pos: number): number | null {
  const f = macroFenceAt(state, pos);
  return f && isDiagramFence(f.lang) ? f.from : null;
}

// Innermost `:::table` containing `pos`, or null.
export function tableDirectiveAt(state: EditorState, pos: number): number | null {
  let best: { from: number; depth: number } | null = null;
  for (const d of resolveDirectiveRanges(state.doc.toString())) {
    if (d.name !== "table" || pos < d.from || pos > d.to) continue;
    if (!best || d.depth > best.depth) best = { from: d.from, depth: d.depth };
  }
  return best ? best.from : null;
}

// Set or drop `{align=…}` on the opening line, keeping other attributes.
export function setTableAlign(view: EditorView, pos: number, align: FenceAlign): void {
  const from = tableDirectiveAt(view.state, pos);
  // A pipe table cannot carry the attribute, so center/right promotes it to :::table.
  if (from == null) {
    if (align === "left") return;
    const blk = tableBlockAt(view.state, pos);
    if (!blk || blk.tier !== "pipe" || !tableSourceEditable(view.state.sliceDoc(blk.from, blk.to))) return;
    const insert = `${tableFence(align as TableAlign)}\n${toHtml(blk.grid)}\n:::`;
    view.dispatch({ changes: { from: blk.from, to: blk.to, insert }, userEvent: "input" });
    return;
  }
  // Left writes plain pipes again when the grid allows.
  if (align === "left") {
    const blk = tableBlockAt(view.state, pos);
    if (blk && blk.tier === "html" && representableAsPipe(blk.grid) && tableSourceEditable(view.state.sliceDoc(blk.from, blk.to))) {
      view.dispatch({ changes: { from: blk.from, to: blk.to, insert: toPipe(blk.grid) }, userEvent: "input" });
      return;
    }
  }
  const line = view.state.doc.lineAt(from);
  const open = parseDirectiveOpen(line.text);
  if (!open || open.name !== "table") return;
  const attrs: Record<string, string> = { ...(open.attrs ?? {}) };
  if (align === "left") delete attrs.align;
  else attrs.align = align; // fixed enum only (XSS boundary: enum → class)
  const label = open.label ? `[${open.label}]` : "";
  const next = `${":".repeat(open.colons)}table${label}${serializeDirectiveAttrs(Object.keys(attrs).length ? attrs : undefined)}`;
  if (next === line.text) return;
  view.dispatch({ changes: { from: line.from, to: line.to, insert: next }, userEvent: "input" });
}
const ALIGN_ICON: Record<FenceAlign, string> = {
  left: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 6h13M3 12h18M3 18h13"/></svg>',
  center: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6h12M3 12h18M6 18h12"/></svg>',
  right: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M8 6h13M3 12h18M8 18h13"/></svg>',
};

// Align control for standalone images and diagrams.
function makeAlignSegment(current: FenceAlign, pick: (a: FenceAlign) => void): HTMLElement {
  const seg = document.createElement("div");
  seg.className = "cm-lp-macro-align cm-lp-align-seg";
  seg.setAttribute("data-testid", "macro-align");
  seg.setAttribute("data-align", current); // the live current align (read by handlers/tests)
  for (const a of ["left", "center", "right"] as const) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "cm-lp-align-seg-btn";
    b.innerHTML = ALIGN_ICON[a];
    b.dataset.tip = `Align ${a}`;
    b.setAttribute("data-testid", `macro-align-${a}`);
    b.setAttribute("data-align", a);
    b.setAttribute("aria-pressed", String(a === current));
    b.classList.toggle("cm-lp-align-seg-on", a === current);
    b.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); pick(a); });
    seg.appendChild(b);
  }
  return seg;
}
// In place, keeping the loaded image.
function updateAlignSegment(seg: HTMLElement, current: FenceAlign): void {
  seg.setAttribute("data-align", current);
  for (const b of Array.from(seg.querySelectorAll<HTMLButtonElement>(".cm-lp-align-seg-btn"))) {
    const on = b.getAttribute("data-align") === current;
    b.setAttribute("aria-pressed", String(on));
    b.classList.toggle("cm-lp-align-seg-on", on);
  }
}

// Select, edit, render and delete all act on the innermost macro. `closest('[data-mac-pos]')` finds it
// because DOM nesting mirrors macro nesting; innermostMacroAt re-resolves the live range.
export function resolveNestedAnchor(target: EventTarget | null): number | null {
  const el = (target as HTMLElement | null)?.closest?.("[data-mac-pos]") as HTMLElement | null;
  if (!el) return null;
  const v = Number(el.dataset.macPos);
  return Number.isFinite(v) ? v : null;
}
export type InnerMacro = { from: number; to: number; kind: "fence" | "directive"; name: string };
export function innermostMacroAt(state: EditorState, anchor: number): InnerMacro | null {
  const t = tableBlockAt(state, anchor); if (t && directiveMacroAt(state, anchor)?.name === "table") return { from: t.from, to: t.to, kind: "directive", name: "table" };
  const f = macroFenceAt(state, anchor); if (f) return { from: f.from, to: f.to, kind: "fence", name: f.lang };
  const d = directiveMacroAt(state, anchor); if (d) return { from: d.from, to: d.to, kind: "directive", name: d.name };
  return null;
}
// The block a vim line op must take when `pos` is on a structure line of a revealed macro (fence, table
// header or delimiter): a one-line dd would orphan the other fence. Null otherwise.
export function wholeBlockForLineOp(state: EditorState, pos: number): { from: number; to: number } | null {
  const doc = state.doc;
  const line = doc.lineAt(pos);
  const tb = tableBlockAt(state, pos);
  if (tb && tb.tier === "pipe") {
    const head = doc.lineAt(tb.from).number;
    if (line.number === head || line.number === head + 1) return { from: tb.from, to: tb.to };
  }
  const m = innermostMacroAt(state, pos);
  if (!m) return null;
  const open = doc.lineAt(m.from);
  const close = doc.lineAt(Math.min(m.to, doc.length));
  if (line.from !== open.from && line.from !== close.from) return null;
  return { from: open.from, to: close.to };
}

// Innermost macro's whole lines plus one separator line, for Backspace, Delete and dd.
export function nestedDeleteChange(state: EditorState, anchor: number): { from: number; to: number } | null {
  const m = innermostMacroAt(state, anchor);
  if (!m) return null;
  const doc = state.doc;
  const fromLine = doc.lineAt(m.from);
  const toLine = doc.lineAt(Math.min(m.to, doc.length));
  return { from: fromLine.from, to: Math.min(toLine.to + 1, doc.length) };
}
// Open the selected nested macro's editUI (or modal). False if the anchor resolves to nothing.
export function enterNestedMacroAt(view: EditorView, sel: NestedSelection): boolean {
  if (view.state.readOnly) return false;
  const m = innermostMacroAt(view.state, sel.anchor);
  if (!m) return false;
  if (m.kind === "fence") {
    const fence = macroFenceAt(view.state, sel.anchor);
    if (fence?.macro.richEditUI?.present === "modal") { openMacroModal(view, fence.macro, () => fence.from, currentMacroTheme()); return true; }
  }
  view.dispatch({ effects: setNestedEditActive.of({ nested: { from: m.from, to: m.to }, anchor: sel.anchor, container: sel.container }) });
  view.focus();
  return true;
}

// Mount the nested macro's editUI into `slot`. A callout owns its whole block; columns, tabs and fences
// own their body. True if mounted.
function mountNestedEditIsland(view: EditorView, slot: HTMLElement, sel: NestedSelection): boolean {
  const state = view.state;
  const m = innermostMacroAt(state, sel.anchor);
  if (!m) return false;
  const doc = state.doc;
  const to = Math.min(m.to, doc.length);
  const host = document.createElement("div");
  host.className = "cm-lp-nested-edit-island";
  host.setAttribute("data-testid", "nested-edit-island");
  // Keep mousedown from CM, which would tear the island down. No preventDefault (the field must focus),
  // and keydown still reaches CM for Escape.
  host.addEventListener("mousedown", (e) => e.stopPropagation());
  const clearAndRender = () => { view.dispatch({ effects: setNestedEditActive.of(null) }); view.focus(); };
  if (m.kind === "directive") {
    const macro = findDirectiveMacro(m.name) ?? noteCalloutMacro;
    // :::table → in-editor WYSIWYG grid. One the grid can't hold gets the source panel below.
    if (macro.richEditUI?.present === "inline" && tableSourceEditable(doc.sliceString(m.from, to))) {
      const hostApi = makeInnerEditHost(view, m.from, to, tableTier);
      const ctrl = tableInlineEditor.mount(host, hostApi);
      host.querySelector('[data-testid="table-done"]')?.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); ctrl.destroy(); clearAndRender(); });
      slot.replaceWith(host);
      return true;
    }
    if (macro.editUI?.present === "inline") {
      // The verbatim open fence is re-used so `::::columns` round-trips.
      const isCallout = !!macro.containerClass;
      const first = doc.lineAt(m.from);
      const last = doc.lineAt(Math.min(m.to, doc.length) - 1);
      const openLine = first.text;
      const closeMark = openLine.match(/^\s*([`~:]+)/)?.[1] ?? ":::";
      const bodyLines: string[] = [];
      for (let n = first.number + 1; n < last.number; n++) bodyLines.push(doc.line(n).text);
      const source = isCallout ? doc.sliceString(m.from, to) : bodyLines.join("\n");
      const wrap = isCallout ? (b: string) => b : (b: string) => `${openLine}\n${b}\n${closeMark}`;
      const save = (newBody: MacroSource) => {
        view.dispatch({ changes: editUISaveChange(m.from, to, wrap, macro.tier, newBody) });
        view.focus();
      };
      macro.editUI.mount(host, asMacroSource(source), { theme: currentMacroTheme() }, save);
      slot.replaceWith(host);
      return true;
    }
  }
  // Anything without an in-place editUI gets a raw source panel.
  const src = doc.sliceString(m.from, to);
  const ta = document.createElement("textarea");
  ta.className = "cm-lp-nested-edit-src";
  ta.setAttribute("data-testid", "nested-edit-src");
  ta.value = src;
  ta.spellcheck = false;
  ta.addEventListener("mousedown", (e) => e.stopPropagation());
  ta.addEventListener("change", () => { view.dispatch({ changes: { from: m.from, to, insert: ta.value } }); view.focus(); });
  host.appendChild(ta);
  slot.replaceWith(host);
  return true;
}

// The tagged subtree for an anchor.
function findNestedSlot(root: HTMLElement, anchor: number): HTMLElement | null {
  return root.querySelector(`[data-mac-pos="${anchor}"]`);
}

// Inline CM6 island editing a column/tab body. It holds its own document and commits on blur with one
// Y.Text replace (no second CRDT). The view is stashed on the DOM so destroy() disposes it on every
// unmount. `flush` commits synchronously, so an outer island includes nested islands' edits. True if
// mounted.
type SlotHost = HTMLElement & { __slotHandle?: { flush(): void; destroy(): void } };

// The host's live-preview factory for nested editors, without collab/presence or host chrome. Null in
// bare test mounts (plain text).
export type NestedLivePreviewEnv = { vim: boolean; displayMode: DisplayMode };
export const nestedLivePreviewConfig = Facet.define<(env: NestedLivePreviewEnv) => Extension, ((env: NestedLivePreviewEnv) => Extension) | null>({
  combine: (v) => (v.length ? v[v.length - 1]! : null),
});

// Rendered typography and no horizontal padding or gutter, so text does not shift when the island opens.
const slotIslandTheme = EditorView.theme({
  "&": { fontSize: "inherit", background: "transparent" },
  ".cm-content": { fontFamily: "inherit", padding: "0" },
  ".cm-line": { padding: "0" },
  ".cm-scroller": { fontFamily: "inherit", lineHeight: "inherit" },
  "&.cm-focused": { outline: "none" },
});

// Host surface for a macro: a handle, never the view. MountedSurface adds the caret accessors for the
// co-edit swap.
type MountedSurface = HostSurfaceHandle & {
  caret(): { anchor: number; head: number };
  restoreCaret(sel: { anchor: number; head: number }): void;
};

function mountHostSurface(view: EditorView, opts: HostSurfaceOptions, collab?: { text: Y.Text; awareness: unknown }): MountedSurface {
  const factory = view.state.facet(nestedLivePreviewConfig);
  const markdown = opts.kind !== "code"; // prose by default
  const handle = mountSourceEditor({
    parent: opts.parent,
    doc: opts.doc,
    dark: currentMacroTheme() === "dark",
    testid: opts.testid ?? "macro-surface",
    vim: view.state.facet(vimEnabled),
    // Shared ephemeral Y.Text when co-occupied. Absent means private.
    collab,
    // Prose surfaces get the page's decorations and keymaps. Code panes stay plain.
    extraExtensions: markdown && factory
      ? [factory({ vim: view.state.facet(vimEnabled), displayMode: view.state.facet(displayMode) === "wysiwyg" ? "wysiwyg" : "live" })]
      : [],
    ...(markdown ? { theme: slotIslandTheme } : {}),
    onInput: (v) => opts.onInput?.(asMacroSource(v)),
    onCommit: (v) => opts.onCommit?.(asMacroSource(v)),
  });
  // Markdown panels open in vim insert mode, so the first Escape returns to normal mode inside.
  if (markdown && view.state.facet(vimEnabled)) {
    const cm = getCM(handle.view);
    if (cm) { try { Vim.handleKey(cm, "i", "mapping"); } catch { /* vim unavailable */ } }
  }
  return {
    getValue: () => asMacroSource(handle.getValue()),
    focus: () => handle.focus(),
    inVimInsert: () => handle.inVimInsert(),
    destroy: () => handle.destroy(),
    // For a co-edit swap. It is not part of the macro-facing HostSurfaceHandle.
    caret: () => ({ anchor: handle.view.state.selection.main.anchor, head: handle.view.state.selection.main.head }),
    restoreCaret: (sel: { anchor: number; head: number }) => {
      // Clamp: the body may have merged peer edits.
      const len = handle.view.state.doc.length;
      const clamp = (n: number) => Math.max(0, Math.min(n, len));
      handle.view.dispatch({ selection: { anchor: clamp(sel.anchor), head: clamp(sel.head) } });
    },
  };
}

function mountSlotEditIsland(view: EditorView, cell: HTMLElement, container: { from: number; to: number }, index: number, childName: "column" | "tab", dark: boolean, bodyFrom: number, caretAnchor?: number | null): boolean {
  const doc = view.state.doc;
  const items = resolveDirectiveRanges(doc.toString()).filter((r) => r.name === childName && r.from >= container.from && r.to <= container.to);
  const it = items[index];
  if (!it) return false;
  // The lines between the child's fences.
  const first = doc.lineAt(it.from);
  const closeLine = doc.lineAt(Math.min(it.to, doc.length));
  const fb = first.number + 1, lb = closeLine.number - 1;
  const hasBody = lb >= fb && fb <= doc.lines;
  const bodyText = hasBody ? doc.sliceString(doc.line(fb).from, doc.line(lb).to) : "";
  // An empty slot: insert after the open fence with newlines, or `hello:::` would break it.
  const insFrom = hasBody ? doc.line(fb).from : first.to;
  const insTo = hasBody ? doc.line(lb).to : first.to;
  const shape = (v: string) => (hasBody ? v : v ? `\n${v}` : "");

  const host = document.createElement("div") as SlotHost;
  host.className = "cm-lp-slot-edit-island";
  host.setAttribute("data-testid", "slot-edit-island");
  host.addEventListener("mousedown", (e) => e.stopPropagation()); // the outer atom must not take the caret
  let committed = false;
  // Flush nested islands first so our value includes their edits. `committed` makes repeats no-ops.
  const flushInnerIslands = () => {
    host.querySelectorAll<SlotHost>(".cm-lp-slot-edit-island").forEach((el) => el.__slotHandle?.flush());
  };
  const commitNow = (_value?: string) => {
    if (committed) return; // write once, never after destroy
    flushInnerIslands(); // deeper islands first
    committed = true;
    // Read after the inner flush.
    const value = handle.getValue();
    // Unchanged: only clear the field (identical text still dirties the doc and history).
    const next = shape(value);
    if (next === view.state.doc.sliceString(insFrom, insTo)) {
      view.dispatch({ effects: setSlotEditActive.of(null) });
    } else {
      view.dispatch({ changes: { from: insFrom, to: insTo, insert: next }, effects: setSlotEditActive.of(null) });
    }
    view.focus();
  };
  // Extensions from the host's shared factory. displayMode follows the outer editor.
  const factory = view.state.facet(nestedLivePreviewConfig);
  const handle = mountSourceEditor({
    parent: host,
    doc: bodyText,
    dark,
    testid: "slot-edit-src",
    guardTeardownBlur: true, // an editUI swap must not commit the island
    vim: view.state.facet(vimEnabled),
    extraExtensions: factory
      ? [factory({ vim: view.state.facet(vimEnabled), displayMode: view.state.facet(displayMode) === "wysiwyg" ? "wysiwyg" : "live" })]
      : [],
    theme: slotIslandTheme, // body typography
    onInput: () => {}, // no doc write until blur
    onCommit: commitNow,
  });
  // Commit on capture-phase pointerdown, before the outer view starts a selection: shrinking the doc
  // mid-click makes CM throw "Selection points outside of document".
  const onDocPointerDown = (e: PointerEvent) => {
    const t = e.target as HTMLElement | null;
    if (!t || host.contains(t)) return;
    // Clicks inside a macro modal opened from here must not commit, or the modal's Save is lost.
    if (t.closest("[data-testid=macro-modal], .wks-macro-modal")) return;
    const wrapEl = host.closest(".cm-lp-macro-wrap") as HTMLElement | null;
    // A click on the active tab renames: commit, then mount the rename on the rebuilt widget by offset and
    // index. preventDefault, since later mouse events would hit a shifted element.
    const ownBarTab = t.closest(".cm-lp-tab") as HTMLElement | null;
    if (ownBarTab && wrapEl?.contains(ownBarTab)) {
      if (!ownBarTab.classList.contains("cm-lp-tab-active")) return;
      e.preventDefault();
      // Resolve live: dataset.layoutFrom may be from an earlier build.
      const startFrom = String(view.posAtDOM(wrapEl));
      const idx = Array.from(ownBarTab.parentElement?.querySelectorAll(".cm-lp-tab") ?? []).indexOf(ownBarTab);
      commitNow(handle.getValue());
      if (startFrom == null || idx < 0) return;
      setTimeout(() => {
        const nw = view.dom.querySelector(`[data-layout-from="${startFrom}"]`) as HTMLElement | null;
        const cellNew = nw?.querySelectorAll<HTMLElement>(".cm-lp-tab")[idx];
        if (nw && cellNew) startTabRename(view, nw, cellNew, idx);
      }, 0);
      return;
    }
    if (!ownBarTab && t.closest(".cm-lp-tabbar") && wrapEl?.contains(t)) return;
    commitNow(handle.getValue());
  };
  document.addEventListener("pointerdown", onDocPointerDown, true);
  // MacroWidget.destroy(dom) disposes this and sets `committed`, so no stale-offset write follows.
  host.__slotHandle = { flush: () => commitNow(), destroy: () => { committed = true; document.removeEventListener("pointerdown", onDocPointerDown, true); handle.destroy(); } };
  // Stop keydown at the island boundary, or the outer vim treats it as motions and unmounts the island.
  // Escape: sample vim mode before the island consumes it. Insert-mode Escape stops here, and normal-mode
  // bubbles to escExit.
  let escWasInsert = false;
  host.addEventListener("keydown", (e) => { if (e.key === "Escape") escWasInsert = handle.inVimInsert(); }, true);
  host.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (escWasInsert) { escWasInsert = false; e.stopPropagation(); return; }
      // Commit before escExit clears the field, or the text is dropped.
      commitNow(handle.getValue());
      return;
    }
    e.stopPropagation();
  });
  cell.replaceWith(host); // for columns: the column cell. For tabs it is the active panel.
  // Tab switching only toggles display, so an island on the old tab would keep editing it. Commit and
  // close from a capture listener on the tab bar, since the button's mousedown is too late.
  if (childName === "tab") {
    const bar = host.closest(".cm-lp-tabs")?.querySelector(".cm-lp-tabbar");
    bar?.addEventListener("mousedown", (e) => {
      const t = e.target as HTMLElement;
      if (t.closest(".cm-lp-tab-remove")) return;
      const btn = t.closest(".cm-lp-tab");
      if (!btn) return;
      const clicked = Array.from(bar.querySelectorAll(".cm-lp-tab")).indexOf(btn);
      if (clicked === index) return;
      setActiveTabIndex(bodyFrom, clicked); // the rebuild (below) restores the active tab from this
      commitNow(handle.getValue());
    }, true);
  }
  // Focus after CM attaches the DOM. Put the island's caret on the clicked block (the island doc is the
  // body verbatim).
  const islandCaret = caretAnchor != null && hasBody
    ? Math.max(0, Math.min(caretAnchor - doc.line(fb).from, bodyText.length))
    : null;
  requestAnimationFrame(() => {
    handle.focus();
    if (islandCaret != null) handle.view.dispatch({ selection: EditorSelection.cursor(islandCaret) });
  });
  return true;
}

// Stashed on the DOM so updateDOM can reuse it and the current instance's destroy() releases it.
type MwDom = HTMLElement & { __mwKey?: { body: string; theme: MacroTheme; name: string; foldable: boolean; align: FenceAlign; wysiwyg: boolean }; __mwRo?: ResizeObserver; __mwObjUrl?: string };

class MacroWidget extends WidgetType {
  private ro?: ResizeObserver;
  private objectUrl?: string; // revoked on destroy
  private destroyed = false; // guards the async swap against teardown
  // `from`/`bodyFrom` tag nested macros. `nestedSel`/`nestedEdit` are this widget's nested state. eq()
  // compares stable keys so unrelated selection moves do not rebuild.
  constructor(readonly macro: RenderableMacro, readonly body: string, readonly foldable: boolean, readonly name: string, readonly selected: boolean, readonly theme: MacroTheme, readonly from = 0, readonly to = 0, readonly bodyFrom = 0, readonly nestedSel: NestedSelection | null = null, readonly nestedEdit: NestedSelection | null = null, readonly align: FenceAlign = "center", readonly wysiwyg = false, readonly slotEdit: SlotEdit | null = null) {
    super();
  }
  private nestedKey(v: NestedSelection | null) { return v ? `${v.nested.from}:${v.nested.to}:${v.anchor}` : ""; }
  // Stable key: rebuild only when the edited slot changes.
  private slotKey(v: SlotEdit | null) { return v ? `${v.container.from}:${v.container.to}:${v.index}` : ""; }
  // Shared by render and click. backlinks/children are exempt: their body is always empty.
  private showsEmptyPlaceholder(): boolean {
    return this.body.trim() === "" && this.name !== "backlinks" && this.name !== "children";
  }
  get estimatedHeight() { return this.name === "table" ? htmlTableHeight(this.body) : -1; }
  eq(other: MacroWidget) {
    // Compare `name`. The directive renderer passes a fresh `macro` object literal each render, and
    // recreating the widget on every j/k leaves vim with stale geometry. `theme` matters because some
    // macros bake colours in.
    return other.name === this.name && other.body === this.body && other.foldable === this.foldable && other.selected === this.selected && other.theme === this.theme && other.align === this.align && other.wysiwyg === this.wysiwyg
      && this.nestedKey(other.nestedSel) === this.nestedKey(this.nestedSel) && this.nestedKey(other.nestedEdit) === this.nestedKey(this.nestedEdit)
      && this.slotKey(other.slotEdit) === this.slotKey(this.slotEdit);
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = `cm-lp-macro-wrap ${ATOM_BOX_CLASS}`;
    // `data-wks-el` lets cross-surface parity checks tell the editor from the print portal.
    wrap.setAttribute("data-wks-el", this.name);
    // Atom-class bodies never show the text I-beam.
    if (ATOM_CLASS_MACROS.has(this.name)) wrap.classList.add("cm-lp-atom-body");
    // Alignment comes only from alignClassFor().
    const alignClass = alignClassFor(this.name, this.body, this.align);
    if (alignClass) wrap.classList.add(alignClass);
    // A caret on the atom selects it. With a nested macro selected or an island open, the container gets a
    // grey context highlight and only the inner element gets the accent ring.
    const nestedActive = !!(this.nestedSel || this.nestedEdit || this.slotEdit);
    if (nestedActive) wrap.classList.add("cm-lp-nested-host");
    else if (this.selected) wrap.classList.add("cm-lp-atom-sel");
    // Some liveRenders output nothing for an empty body, so show a placeholder to keep it visible.
    if (this.showsEmptyPlaceholder()) {
      // backlinks and children skip it because their content is host-resolved. tagged's body holds the tag name.
      const ph = document.createElement("div");
      ph.className = "cm-lp-macro cm-lp-macro-empty";
      ph.setAttribute("data-testid", "macro-empty");
      // Inline macros edit in place. Modal ones (Excalidraw) open a separate editor.
      const opens = editModeOf(this.macro) === "modal";
      ph.textContent = macroPlaceholder(this.name, opens ? "empty-open" : "empty-edit");
      // No click handler: the edit button and Ctrl+Enter cover it, and a programmatic entry from a cold
      // caret would be re-synced away.
      wrap.appendChild(ph);
    } else {
      // Base offset so nested macros tag themselves (data-mac-pos). It is reset right after.
      const isLayout = this.name === "columns" || this.name === "tabs";
      // Lookup key for the rename flow. An in-slot commit never moves the container's start.
      if (isLayout) wrap.dataset.layoutFrom = String(this.from);
      // Same dispatch as the md-render sinks, with the nested hosts installed for this call only.
      // `onThrow: "throw"` keeps a throwing macro visible.
      const rendered = withNestedMacroHosts(view, this.theme, () => dispatchMacroRender(
        this.macro,
        this.body,
        {
          theme: this.theme,
          ...(isLayout ? { baseOffset: this.bodyFrom } : {}),
          onThrow: "throw",
          // An empty list keeps a dim placeholder on the edit surface. A read surface collapses it.
          slotEnv: {
            list: view.state.facet(listSource),
            embed: {
              build: (url: string) => buildEmbedElement(url, view.state.facet(embedAllowlist), {
                checkFrameability: view.state.facet(embedFrameabilityCheck) ?? undefined,
                onMeasure: () => view.requestMeasure(),
              }),
            },
            editable: !view.state.readOnly,
            label: directiveLabel(view.state.doc.lineAt(this.from).text, this.name),
            onMeasure: () => view.requestMeasure(),
          },
        },
      ))!;
      wrap.appendChild(rendered);
      // Ring and edit button on the selected nested subtree, or its editUI island.
      if (isLayout && !view.state.readOnly) {
        if (this.nestedEdit) {
          const slot = findNestedSlot(rendered, this.nestedEdit.anchor);
          if (slot) mountNestedEditIsland(view, slot, this.nestedEdit);
        } else if (this.nestedSel) {
          const slot = findNestedSlot(rendered, this.nestedSel.anchor);
          if (slot) {
            slot.classList.add("cm-lp-nested-sel");
            slot.style.position = "relative"; // guarantee the slot is the button's offset parent
            // inline position: a class alone loses to a positioned ancestor at depth 3, putting the pencil at the
            // top of the tabs
            const edit = document.createElement("button");
            edit.type = "button";
            edit.className = "cm-lp-macro-edit cm-lp-macro-edit-hint cm-lp-nested-macro-edit";
            edit.dataset.tip = "Edit this block (Ctrl+Enter)";
            edit.innerHTML = MACRO_EDIT_BUTTON_HTML; // Ctrl+↵ works directly here
            edit.setAttribute("data-testid", "nested-macro-edit");
            edit.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); enterNestedMacroAt(view, this.nestedSel!); });
            slot.appendChild(edit);
          }
        }
        // Every editable slot gets its own edit button (in Live, pointing at a nested macro hides the
        // container chrome). The layout pass controls visibility through `cm-aff-shown`, since `:hover` cannot express it. The slot with
        // the selection pencil is skipped.
        {
          const activeAnchor = this.nestedEdit?.anchor ?? this.nestedSel?.anchor ?? null;
          for (const slot of Array.from(rendered.querySelectorAll<HTMLElement>("[data-mac-pos]"))) {
            const anchor = Number(slot.dataset.macPos);
            if (!Number.isFinite(anchor) || anchor === activeAnchor) continue;
            const m = innermostMacroAt(view.state, anchor);
            if (!m) continue;
            // Callout type names resolve to noteCalloutMacro.
            const macro = m.kind === "fence"
              ? findFenceMacro(m.name)
              : (findDirectiveMacro(m.name) ?? (CALLOUT_TYPES.includes(m.name as (typeof CALLOUT_TYPES)[number]) ? noteCalloutMacro : undefined));
            if (!macro || !hasEditUI(macro)) continue;
            slot.style.position = "relative"; // offset parent for the absolutely-positioned pencil
            const edit = document.createElement("button");
            edit.type = "button";
            // Hidden until the slot is hovered.
            edit.className = "cm-lp-macro-edit cm-lp-macro-edit-hint cm-lp-nested-macro-edit cm-lp-nested-macro-edit-hover";
            edit.dataset.tip = "Edit this block (Ctrl+Enter)";
            edit.innerHTML = MACRO_EDIT_BUTTON_HTML;
            edit.setAttribute("data-testid", "nested-macro-edit");
            const container = { from: this.from, to: this.to };
            edit.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); enterNestedMacroAt(view, { nested: { from: m.from, to: m.to }, anchor, container }); });
            slot.appendChild(edit);
          }
        }
      }
      // The macro returned source. For a host-renderable lang, swap in the rendered image. Failure keeps the
      // source. Once per widget instance.
      const renderDiagram = view.state.facet(diagramRenderer);
      if (HOST_RENDERABLE.has(this.name) && this.body.trim() && renderDiagram !== noopDiagramRenderer) {
        // Rendering can take seconds, so say it is loading.
        const sizeKey = `${this.name}:${this.body.trim()}`;
        const attempt = () => {
          const height = recallSize(sizeKey)?.height;
          const pending = loadingBlock({ shape: "diagram", label: macroPlaceholder(this.name, "loading"), height });
          pending.setAttribute("data-testid", `macro-${this.name}-pending`);
          // A diagram drawn before holds its place, so the source is not shown in between.
          if (height) rendered.classList.add("wks-loading-swap");
          rendered.appendChild(pending);
          const settled = () => { pending.remove(); rendered.classList.remove("wks-loading-swap"); };
          // Invalid shows an error. An outage says so and offers a retry. The source stays either way.
          const problem = (reason: "invalid" | "unavailable") => {
            wrap.classList.add("cm-lp-macro-error");
            const err = reason === "invalid"
              ? failedNotice(macroPlaceholder(this.name, "invalid"))
              : macroFailed(this.name, () => { wrap.classList.remove("cm-lp-macro-error"); attempt(); });
            err.classList.add("cm-lp-macro-error-msg");
            err.setAttribute("data-testid", `macro-${this.name}-error`);
            rendered.prepend(err);
          };
          void renderDiagram(this.name, this.body, this.theme).then((res) => {
            if (this.destroyed) return; // torn down mid-fetch
            settled();
            const v = diagramVerdict(res);
            if (!("blob" in v)) {
              if (v.reason !== "degrade") problem(v.reason === "invalid" ? "invalid" : "unavailable"); // unconfigured keeps the source
              return;
            }
            this.objectUrl = URL.createObjectURL(v.blob);
            (wrap as MwDom).__mwObjUrl = this.objectUrl; // travel with the DOM for updateDOM reuse

            const img = document.createElement("img");
            img.className = "cm-lp-macro-rendered";
            img.alt = `${this.name} diagram`;
            img.setAttribute("data-testid", `macro-${this.name}-rendered`);
            img.src = this.objectUrl;
            img.addEventListener("load", () => rememberSize(sizeKey, { width: img.offsetWidth, height: img.offsetHeight }));
            rendered.replaceChildren(img); // the outer macro div (class/testid) stays, and the inner source becomes the image
            const macro = findFenceMacro(this.name);
            if (macro) markFigure(rendered, { name: () => macroDisplayName(macro) });
          }, () => {
            if (this.destroyed) return;
            settled();
            problem("unavailable");
          });
        };
        attempt();
      }
      // Transclude: the host resolves the page (authz re-checked) and it renders in place. null is one
      // placeholder for denied, cycle and missing. Once per instance.
      const resolveTransclude = view.state.facet(transcludeResolver);
      if (this.name === "embed-page" && resolveTransclude !== noopTranscludeResolver) { // `:::embed-page`
        const sizeKey = `embed-page:${this.body.trim()}`;
        renderWhenReady(rendered, {
          macro: "embed-page",
          key: sizeKey,
          load: () => resolveTransclude(this.body),
          stale: () => this.destroyed,
          draw: (content) => {
            rendered.replaceChildren();
            if (content == null) {
              const ph = document.createElement("div");
              ph.className = "cm-lp-embed-page-denied";
              ph.setAttribute("data-testid", "macro-embed-page-denied");
              // One label for denied, cycle and missing, so nothing is revealed.
              ph.textContent = deniedEmbedLabel(); // does not reveal whether the page exists
              rendered.appendChild(ph);
            } else {
              appendMarkdownInto(rendered, content); // sanitized DOM (no innerHTML); .wks-prose
            }
          },
        });
        trackSize(rendered, sizeKey);
      }
      // External embeds go through a `{kind:"embed"}` host slot.
    }
    if (!view.state.readOnly) {
      // A body click only selects. A stray click must not launch an editor (Excalidraw would pop a modal).
      // Exception: a non-empty table keeps click-to-edit. editModeOf defaults to "inline" even with no edit
      // UI, so check for an actual rich editor.
      const clickEdits = !this.macro.editUI && this.macro.richEditUI?.present === "inline" && !this.showsEmptyPlaceholder(); // table only
      const isLayout = this.name === "columns" || this.name === "tabs";
      wrap.addEventListener("mousedown", (e) => {
        e.preventDefault();
        // Right-click opens the context menu. Moving the caret in would reveal and remove the widget first.
        if (e.button !== 0) return;
        // Clicking a nested macro selects it (caret stays on the container, a display-only field holds the
        // selection). Clicking the container's own structure selects the container.
        if (isLayout) {
          const anchor = resolveNestedAnchor(e.target);
          if (anchor != null) {
            // data-mac-pos is a build-time offset and eq() keeps this DOM across edits above, so shift by
            // posAtDOM - this.from.
            const delta = view.posAtDOM(wrap) - this.from;
            const m = innermostMacroAt(view.state, anchor + delta);
            if (m) {
              view.dispatch({ selection: EditorSelection.cursor(view.posAtDOM(wrap)), effects: setNestedSelection.of({ nested: { from: m.from, to: m.to }, anchor: anchor + delta, container: { from: this.from + delta, to: this.to + delta } }) });
              view.focus();
              return;
            }
          }
          if (view.state.field(nestedSelectionField, false)) { view.dispatch({ effects: setNestedSelection.of(null) }); }
        }
        if (clickEdits && enterMacroAt(view, view.posAtDOM(wrap))) return;
        view.dispatch({ selection: EditorSelection.cursor(view.posAtDOM(wrap)) });
        view.focus();
      });
      // Edit button for the rich UI, shown on hover or selection (for keyboard users), hidden while a nested
      // macro is selected. A flex row because the "Ctrl+↵" hint widens it.
      const btnRow = document.createElement("div");
      btnRow.className = "cm-lp-macro-btnrow";
      wrap.appendChild(btnRow);
      // Atoms with no edit UI (children, backlinks) get the button too, doing what Ctrl+Enter does.
      if (!hasEditUI(this.macro) && !nestedActive) {
        const entry = document.createElement("button");
        entry.type = "button";
        entry.className = "cm-lp-macro-edit cm-lp-macro-edit-hint";
        entry.dataset.tip = "Edit (Ctrl+Enter)";
        entry.innerHTML = MACRO_EDIT_BUTTON_HTML;
        entry.setAttribute("data-testid", "macro-entry-pill");
        entry.addEventListener("mousedown", (e) => {
          e.preventDefault();
          e.stopPropagation();
          view.dispatch({ selection: EditorSelection.cursor(view.posAtDOM(wrap)) }); // park on the atom first
          enterMacroCommand(view); // the Ctrl+Enter action (retarget picker / raw reveal, per macro class)
        });
        btnRow.appendChild(entry);
      }
      if (hasEditUI(this.macro) && !nestedActive) {
        const edit = document.createElement("button");
        edit.type = "button";
        edit.className = "cm-lp-macro-edit cm-lp-macro-edit-hint";
        edit.dataset.tip = "Edit (Ctrl+Enter)";
        edit.innerHTML = MACRO_EDIT_BUTTON_HTML;
        edit.setAttribute("data-testid", "macro-edit");
        edit.addEventListener("mousedown", (e) => {
          e.preventDefault();
          e.stopPropagation();
          enterMacroAt(view, view.posAtDOM(wrap));
        });
        btnRow.appendChild(edit);
      }
      // Align control for diagrams, hidden while a nested macro is selected. It is also in the context menu.
      if (isDiagramFence(this.name) && !nestedActive) {
        // Writes the fence's `align=`.
        btnRow.appendChild(makeAlignSegment(this.align, (a) => setDiagramAlign(view, view.posAtDOM(wrap), a)));
      }
      // The same on `:::table` (`{align=…}`).
      if (this.name === "table" && !nestedActive) {
        btnRow.appendChild(makeAlignSegment(this.align, (a) => setTableAlign(view, view.posAtDOM(wrap), a)));
      }
      // Columns/tabs: hover `×` per item and a trailing `＋`. The ＋ always renders (it is a flex child, so
      // removing it would reflow). The click handler is what gets gated.
      if ((this.name === "columns" || this.name === "tabs") && !view.state.readOnly) {
        const child = this.name === "columns" ? "column" : "tab";
        const add = document.createElement("button");
        add.type = "button";
        add.className = "cm-lp-layout-item-add";
        add.textContent = "＋";
        add.dataset.tip = `Add ${child}`;
        add.setAttribute("data-testid", `layout-add-${child}`);
        // Inert while a slot is edited: it would invalidate the island's commit offsets.
        add.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); if (view.state.readOnly || view.state.field(slotEditField, false)) return; addLayoutItem(view, view.posAtDOM(wrap), child); });
        (this.name === "columns" ? wrap.querySelector(".cm-lp-columns") : wrap.querySelector(".cm-lp-tabbar"))?.appendChild(add);
      }
      // Always rendered when editable and gated at click time.
      if ((this.name === "columns" || this.name === "tabs") && !view.state.readOnly) {
        const child = this.name === "columns" ? "column" : "tab";
        const contentSel = this.name === "columns" ? ".cm-lp-column" : ".cm-lp-tabpanel";
        // Always rendered to avoid reflow.
        {
        const cells = wrap.querySelectorAll<HTMLElement>(this.name === "columns" ? ".cm-lp-column" : ".cm-lp-tab");
        cells.forEach((cell: HTMLElement, i: number) => {
          // A span since the tab × sits inside a <button>; the icon has no text node, so the label stays clean.
          const x = document.createElement("span");
          x.setAttribute("role", "button");
          x.className = this.name === "columns" ? "cm-lp-layout-item-remove" : "cm-lp-tab-remove";
          x.setAttribute("aria-label", `Remove ${child}`);
          x.dataset.tip = `Remove ${child}`;
          x.setAttribute("data-testid", `layout-remove-${child}`);
          x.innerHTML = ICON_CLOSE;
          // stopPropagation so removal does not select or switch. Gated at click time: the DOM survives mode
          // switches.
          x.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); if (view.state.readOnly || view.state.field(slotEditField, false)) return; removeLayoutItemAt(view, view.posAtDOM(wrap), child, i); });
          if (this.name === "columns") cell.style.position = "relative"; // the × is absolutely placed in the cell
          cell.appendChild(x);
          // Re-clicking the active tab renames it. This runs in the capture phase, before activate() changes classes.
          if (this.name === "tabs") {
            cell.addEventListener("mousedown", (e) => {
              if (e.button !== 0 || view.state.readOnly) return;
              if ((e.target as HTMLElement).closest(".cm-lp-tab-remove, .cm-lp-tab-rename-input")) return;
              if (!cell.classList.contains("cm-lp-tab-active")) return; // first click = switch (bubble handler)
              e.preventDefault();
              e.stopImmediatePropagation(); // must not re-run activate or the tab-switch commit
              // Only without an island. With one, its capture handler does this.
              startTabRename(view, wrap, cell, i);
            }, true);
          }
        });
        if (this.slotEdit) {
          // The edited slot's cell becomes the island. Other cells get no open listeners: a preventDefault'd open
          // would skip the island's blur commit.
          wrap.classList.add("cm-lp-slot-edit-host");
          const slotCell = wrap.querySelectorAll<HTMLElement>(contentSel)[this.slotEdit.index];
          if (slotCell) mountSlotEditIsland(view, slotCell, { from: this.from, to: this.to }, this.slotEdit.index, child, this.theme === "dark", this.bodyFrom, this.slotEdit.caretAnchor);
        } else {
        // Clicking a slot's content (nested macros included) opens its island; ×, ＋ and tabs are ignored.
        const name = this.name;
        const buildFrom = this.from; // base of the build-time [data-mac-pos] tags
        wrap.querySelectorAll<HTMLElement>(contentSel).forEach((slot: HTMLElement, i: number) => {
          slot.addEventListener("mousedown", (e) => {
            if ((e.target as HTMLElement).closest(".cm-lp-layout-item-remove, .cm-lp-tab-remove, .cm-lp-layout-item-add, .cm-lp-tab")) return;
            // Gated at click time and refused in Reading or read-only.
            if (view.state.readOnly || view.state.facet(displayMode) === "reading") return;
            e.preventDefault();
            e.stopPropagation();
            // Resolved at click time: build-time offsets go stale.
            const start = view.posAtDOM(wrap);
            const dirs = resolveDirectiveRanges(view.state.doc.toString());
            // The containment fallback covers an indented fence.
            const dir = dirs.find((r) => r.name === name && r.from === start)
              ?? dirs.find((r) => r.name === name && r.from <= start && r.to >= start);
            if (!dir) return;
            // A click on a nested macro opens the island with it selected.
            const anchorTag = resolveNestedAnchor(e.target);
            const caretAnchor = anchorTag != null ? anchorTag + (start - buildFrom) : null;
            // No view.focus(): the island focuses itself.
            view.dispatch({ effects: setSlotEditActive.of({ container: { from: dir.from, to: dir.to }, index: i, caretAnchor }) });
          });
        });
        }
        }
      }
      // No retarget or collapse buttons: Ctrl+Enter retargets and vim zc folds.
    }
    // Some macros mount SVG async.
    this.ro = observeBlockResize(view, wrap);
    // On the DOM so updateDOM reuses it and destroy() disconnects it.
    (wrap as MwDom).__mwKey = { body: this.body, theme: this.theme, name: this.name, foldable: this.foldable, align: this.align, wysiwyg: this.wysiwyg };
    (wrap as MwDom).__mwRo = this.ro;
    return wrap;
  }
  // When only `selected` differs, reuse the DOM: re-running liveRender flickers and shifts height.
  updateDOM(dom: HTMLElement): boolean {
    const prev = (dom as MwDom).__mwKey;
    const nestedNow = !!(this.nestedSel || this.nestedEdit);
    const nestedBefore = dom.classList.contains("cm-lp-nested-host");
    // A slot-edit toggle must rebuild to mount or unmount the island.
    const slotNow = !!this.slotEdit;
    const slotBefore = dom.classList.contains("cm-lp-slot-edit-host");
    if (!prev || prev.body !== this.body || prev.theme !== this.theme || prev.name !== this.name || prev.foldable !== this.foldable || prev.wysiwyg !== this.wysiwyg || nestedNow || nestedBefore || slotNow || slotBefore) {
      return false; // rebuild via toDOM
    }
    this.ro = (dom as MwDom).__mwRo; // adopt, so destroy() disconnects it
    this.objectUrl = (dom as MwDom).__mwObjUrl; // so destroy() revokes it
    dom.classList.toggle("cm-lp-atom-sel", this.selected); // ring only
    // Apply align in place: a rebuild re-renders async, collapses the height and makes CM jump.
    if (isDiagramFence(this.name) || this.name === "table") {
      const want = alignClassFor(this.name, this.body, this.align);
      for (const a of ["left", "center", "right"] as const) dom.classList.toggle(`cm-lp-align-${a}`, want === `cm-lp-align-${a}`);
      const seg = dom.querySelector<HTMLElement>(".cm-lp-align-seg"); // update the segment's active side
      if (seg) updateAlignSegment(seg, this.align);
      if (prev) prev.align = this.align;
    }
    return true;
  }
  destroy(dom?: HTMLElement) {
    this.destroyed = true;
    if (this.objectUrl) { URL.revokeObjectURL(this.objectUrl); this.objectUrl = undefined; }
    this.ro?.disconnect();
    this.ro = undefined;
    // Dispose the island's EditorView on every unmount.
    const host = (dom as HTMLElement | undefined)?.querySelector?.(".cm-lp-slot-edit-island") as SlotHost | null;
    host?.__slotHandle?.destroy();
  }
  ignoreEvent() {
    // Don't ignore island events here: keydown would be swallowed and Escape could not reach escExit.
    return false; // clicks pass through so the cursor can enter → reveal raw
  }
}

// Details states: closed shows the "▸ summary" bar. Open adds the body (a display-only toggle, no
// dispatch, remembered in detailsOpenState). With the caret inside it shows raw, via Ctrl+Enter or the edit button.
const detailsOpenState = new Map<number, boolean>();
class DetailsSummaryWidget extends WidgetType {
  private ro?: ResizeObserver;
  private destroyed = false;
  constructor(readonly summary: string, readonly body: string, readonly from: number) { super(); }
  eq(o: DetailsSummaryWidget) { return o.summary === this.summary && o.body === this.body; }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = `cm-lp-details-collapsible ${ATOM_BOX_CLASS}`; // a single enclosing box (border + radius) that grows
    wrap.setAttribute("data-testid", "macro-details");
    const isOpen = detailsOpenState.get(this.from) ?? false;
    wrap.classList.toggle("cm-lp-details-open", isOpen);
    const bar = document.createElement("div");
    bar.className = "cm-lp-details-summary";
    bar.setAttribute("data-testid", "details-summary-bar");
    const arrow = document.createElement("span");
    arrow.className = "cm-lp-details-arrow"; // CSS rotates it when open
    arrow.textContent = "▸";
    const label = document.createElement("span");
    label.className = "cm-lp-details-label";
    label.textContent = ` ${this.summary}`; // textContent only
    bar.append(arrow, label);
    // The grid row animates 0fr↔1fr.
    const bodyWrap = document.createElement("div");
    bodyWrap.className = "cm-lp-details-bodywrap";
    bodyWrap.setAttribute("aria-hidden", String(!isOpen)); // clipped, so also hide from the a11y tree
    // No padding on the clipped child, which would leave height at 0fr.
    const bodyEl = document.createElement("div");
    bodyEl.className = "cm-lp-details-body";
    bodyEl.setAttribute("data-testid", "details-body");
    const bodyInner = document.createElement("div");
    bodyInner.className = "cm-lp-details-body-inner cm-lp-md-directive"; // padding + nested-block styling
    // All nested hosts, or a nested embed stays a placeholder.
    withNestedMacroHosts(view, currentMacroTheme(), () => appendMarkdownInto(bodyInner, this.body)); // shared renderer, sanitized DOM; .wks-prose
    bodyEl.appendChild(bodyInner);
    bodyWrap.appendChild(bodyEl);
    wrap.append(bar, bodyWrap);
    // The toggle works on every surface. Only the edit entry checks readOnly.
    bar.addEventListener("mousedown", (e) => {
      e.preventDefault(); e.stopPropagation();
      const now = !(detailsOpenState.get(this.from) ?? false);
      detailsOpenState.set(this.from, now);
      wrap.classList.toggle("cm-lp-details-open", now);
      bodyWrap.setAttribute("aria-hidden", String(!now));
      // WYSIWYG: park the caret on the block so Ctrl+C takes it whole. In Live that would reveal raw.
      if (!view.state.readOnly && view.state.facet(displayMode) === "wysiwyg") {
        view.dispatch({ selection: EditorSelection.cursor(view.posAtDOM(wrap)) });
        view.focus();
      }
      view.requestMeasure(); // the ResizeObserver follows the transition, and transitionend settles the final height
    });
    // Re-measure when the animation ends.
    bodyWrap.addEventListener("transitionend", (e) => { if (e.propertyName === "grid-template-rows") view.requestMeasure(); });
    if (!view.state.readOnly) {
      // stopPropagation so the bar does not toggle.
      wrap.classList.add("cm-lp-callout-panel-editable");
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "cm-lp-macro-edit cm-lp-macro-edit-hint cm-lp-callout-panel-edit";
      edit.dataset.tip = "Edit (Ctrl+Enter)";
      edit.innerHTML = MACRO_EDIT_BUTTON_HTML;
      edit.setAttribute("data-testid", "details-edit");
      edit.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); enterMacroAt(view, view.posAtDOM(wrap)); view.focus(); });
      wrap.appendChild(edit);
    }
    this.ro = observeBlockResize(view, wrap);
    // Enable transitions after first paint so only user toggles animate.
    requestAnimationFrame(() => { if (!this.destroyed) wrap.classList.add("cm-lp-details-animated"); });
    return wrap;
  }
  destroy() { this.destroyed = true; this.ro?.disconnect(); this.ro = undefined; }
  ignoreEvent() { return false; }
}

// A typed callout is one panel (renderCalloutPanel) with the caret out, raw `:::` with it in.
//
// changeCalloutTypeAt rewrites only the directive name, keeping colons, label and body.
function changeCalloutTypeAt(view: EditorView, blockStart: number, newType: string): void {
  const line = view.state.doc.lineAt(blockStart);
  const m = line.text.match(/^(\s*:{3,}\s*)(\w+)/); // colon run + directive name
  if (!m) return;
  const nameFrom = line.from + m[1]!.length;
  const nameTo = nameFrom + m[2]!.length;
  view.dispatch({ changes: { from: nameFrom, to: nameTo, insert: newType } });
  view.focus();
}

// Type picker from the icon badge.
function openCalloutTypeMenu(view: EditorView, anchor: HTMLElement, blockStart: number): void {
  document.querySelector(".cm-lp-callout-type-menu")?.remove(); // only one at a time
  const menu = document.createElement("div");
  menu.className = "cm-lp-callout-type-menu";
  menu.setAttribute("data-testid", "callout-type-menu");
  // Fixed, outside view.dom, since CM removes widget children it does not own.
  const r = anchor.getBoundingClientRect();
  menu.style.position = "fixed";
  menu.style.top = `${Math.round(r.bottom + 2)}px`;
  menu.style.left = `${Math.round(r.left)}px`;
  for (const ty of CALLOUT_TYPES) {
    // Same chips as the editUI's Type field.
    const b = calloutTypeOption(ty, false);
    b.setAttribute("data-testid", `callout-type-${ty}`);
    b.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); changeCalloutTypeAt(view, blockStart, ty); close(); });
    menu.appendChild(b);
  }
  document.body.appendChild(menu);
  const dismiss = (e: Event) => { if (!menu.contains(e.target as Node)) close(); };
  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
  const close = () => { menu.remove(); document.removeEventListener("pointerdown", dismiss, true); document.removeEventListener("keydown", onKey, true); };
  setTimeout(() => { document.addEventListener("pointerdown", dismiss, true); document.addEventListener("keydown", onKey, true); }, 0);
}

class CalloutWidget extends WidgetType {
  private ro?: ResizeObserver;
  constructor(readonly containerClass: string, readonly icon: string, readonly label: string, readonly body: string, readonly selected: boolean) { super(); }
  eq(o: CalloutWidget) {
    return o.containerClass === this.containerClass && o.icon === this.icon && o.label === this.label && o.body === this.body && o.selected === this.selected;
  }
  get estimatedHeight() { return calloutHeight(this.label, this.body); }
  toDOM(view: EditorView) {
    const el = withNestedMacroHosts(view, currentMacroTheme(), () => renderCalloutPanel(this.containerClass, this.icon, this.label, this.body)); // all nested hosts
    // Atom ring, visible where the caret can rest without revealing (WYSIWYG).
    if (this.selected) el.classList.add("cm-lp-atom-sel");
    if (!view.state.readOnly) {
      // A click places the caret (revealing raw). The panel opens via the pill or Ctrl+Enter. Park on the
      // body line. On the head line the pill stays lit and looks stuck.
      el.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const pos = view.posAtDOM(el);
        const head = view.state.doc.lineAt(pos);
        view.dispatch({ selection: EditorSelection.cursor(Math.min(head.to + 1, view.state.doc.length)) });
        view.focus();
      });
      // The icon badge opens the type picker instead.
      const iconEl = el.querySelector(".cm-lp-callout-panel-icon");
      if (iconEl instanceof HTMLElement) {
        iconEl.style.cursor = "pointer";
        iconEl.style.position = "relative"; // anchor the floating type menu
        iconEl.setAttribute("data-testid", "callout-type-badge");
        iconEl.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); openCalloutTypeMenu(view, iconEl, view.posAtDOM(el)); });
      }
      // WYSIWYG never reveals, so the panel needs its own edit button.
      el.classList.add("cm-lp-callout-panel-editable");
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "cm-lp-macro-edit cm-lp-macro-edit-hint cm-lp-callout-panel-edit";
      edit.dataset.tip = "Edit (Ctrl+Enter)";
      edit.innerHTML = MACRO_EDIT_BUTTON_HTML;
      edit.setAttribute("data-testid", "callout-panel-edit");
      edit.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); enterMacroAt(view, view.posAtDOM(el)); });
      el.appendChild(edit);
    }
    // The nested body renders late.
    this.ro = observeBlockResize(view, el);
    return el;
  }
  destroy() { this.ro?.disconnect(); this.ro = undefined; }
  ignoreEvent() { return false; } // clicks pass through so the caret can enter → reveal raw
}

// Syntax markers reveal as raw text when the selection touches them. Offsets never change. The rule depends on the mode and is
// shared by inline/block reveal and math.ts:
//   readOnly → never (else the default caret at 0 would reveal the first line);
//   source   → always;
//   wysiwyg  → never, markers stay hidden and atomic;
//   live     → where the selection overlaps the marker.
export function syntaxRevealsAt(mode: DisplayMode, readOnly: boolean, underSelection: boolean): boolean {
  if (readOnly) return false;
  if (mode === "source") return true;
  if (mode === "wysiwyg") return false;
  return underSelection;
}
// Explicit entry (macroRenderActiveField) reveals in every editable mode, WYSIWYG included, or
// reveal-only macros would have no edit path there. Containment, so neighbours stay rendered. Exported
// for linkCopyRange in paste-linkify.ts, which must agree.
export function explicitEntryCovers(state: EditorState, from: number, to: number): boolean {
  if (state.readOnly) return false;
  const a = state.field(macroRenderActiveField, false);
  return !!a && a.from <= from && a.to >= to;
}
// Whether anyone has set a selection. The default caret at 0 is not intent and would expose markers at
// the top of a doc, notably in slot islands that mount with their body.
export const selectionTouched = StateField.define<boolean>({
  create: (state) => state.selection.main.head !== 0 || !state.selection.main.empty,
  update: (v, tr) => v || tr.selection !== undefined || tr.docChanged,
});
// States without the field count as touched.
export function selectionEverTouched(state: EditorState): boolean {
  return state.field(selectionTouched, false) ?? true;
}
function rangeRevealed(state: EditorState, from: number, to: number): boolean {
  if (explicitEntryCovers(state, from, to)) return true; // explicit entry wins in every editable mode
  return syntaxRevealsAt(
    state.facet(displayMode),
    state.readOnly,
    selectionEverTouched(state) && state.selection.ranges.some((r) => r.from <= to && r.to >= from),
  );
}

// Linewise: line start to line start or EOF. vim operators create these transiently.
function isLinewiseRange(state: EditorState, r: { from: number; to: number }): boolean {
  if (state.doc.lineAt(r.from).from !== r.from) return false;
  return r.to === state.doc.length || state.doc.lineAt(r.to).from === r.to;
}

function blockRevealed(state: EditorState, from: number, to: number): boolean {
  if (explicitEntryCovers(state, from, to)) return true; // explicit entry wins in every editable mode
  // Block atoms reveal for an empty caret inside, or a selection contained in them. A selection crossing
  // the boundary never reveals (atomicRanges would move under the vim head), and a contained linewise one
  // is excluded so dd/yy takes the whole atom. Non-empty selections are tested by the anchor, so reveal
  // state holds for the life of the selection.
  const containedLinewise = (r: { from: number; to: number }) => r.from >= from && r.to <= to && isLinewiseRange(state, r);
  return syntaxRevealsAt(
    state.facet(displayMode),
    state.readOnly,
    // The mount default does not count.
    selectionEverTouched(state) && state.selection.ranges.some((r) => (r.empty ? r.head >= from && r.head <= to : r.anchor >= from && r.anchor <= to && !containedLinewise(r))),
  );
}

// Whether the caret is in a registered macro strictly inside [from,to]: then the container stays
// rendered and only the inner one reveals. directiveChainAt skips structural directives (:::column).
export function caretInNestedMacro(state: EditorState, from: number, to: number): boolean {
  if (!state.selection.ranges.some((r) => r.from <= to && r.to >= from)) return false; // caret not inside
  const chain = directiveChainAt(state, state.selection.main.head);
  const innermost = chain[chain.length - 1];
  return !!innermost && innermost.from > from && innermost.to <= to;
}
// True only in source mode, which forces raw `:::`.
function isSourceMode(state: EditorState): boolean {
  return !state.readOnly && state.facet(displayMode) === "source";
}
function lineRevealed(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  return rangeRevealed(state, line.from, line.to);
}
// An empty caret within a block atom's range means the atom is selected.
function atomSelected(state: EditorState, from: number, to: number): boolean {
  const s = state.selection.main;
  return !state.readOnly && s.empty && s.head >= from && s.head <= to;
}
// Like `rangeRevealed`, except `atomSelectable` macros (embed-page) are only selected by an empty caret.
// Shared by the widget and fence-hide passes so they agree.
function directiveRevealed(state: EditorState, name: string, from: number, to: number): boolean {
  const macro = findDirectiveMacro(name);
  if (macro?.revealOnCursor && macro.atomSelectable) {
    const active = state.field(macroRenderActiveField, false);
    if (active && active.from <= from && active.to >= to) return true; // Ctrl+Enter / explicit entry
    return blockRevealed(state, from, to) && !atomSelected(state, from, to); // empty caret only
  }
  return blockRevealed(state, from, to); // not on a visual selection
}

// Whether `pos` is in a selected `atomSelectable` atom, where the vim cursor is hidden. Full-doc scan,
// so call it rarely.
export function atomSelectableSelectedAt(state: EditorState, pos: number): boolean {
  if (state.readOnly) return false;
  for (const dir of resolveDirectiveRanges(state.doc.toString())) {
    if (pos < dir.from || pos > dir.to) continue;
    const macro = findDirectiveMacro(dir.name);
    if (macro?.revealOnCursor && macro.atomSelectable && atomSelected(state, dir.from, dir.to) && !directiveRevealed(state, dir.name, dir.from, dir.to)) return true;
  }
  return false;
}

// ── Block-render registry ──────────────────────────────────────
// Each renderer maps syntax-tree nodes to decorations. RenderCtx can only add decorations, so the doc
// stays 1:1 with the Y.Text. A new block type is a new entry in RENDERERS.
export interface RenderCtx {
  readonly state: EditorState;
  // Macro theme. On a theme switch it comes from the redrawMacros payload.
  readonly macroTheme: MacroTheme;
  // Style a range (mark) or a whole line (line decoration at line.from, passing only `from`).
  add(deco: Decoration, from: number, to?: number): void;
  // Hide a marker unless the cursor is on its line. Pass `atomic: false` for whole-line markers (`:::`):
  // an atomic line cannot be landed on, so j/k would skip it.
  hideMarker(from: number, to: number, deco?: Decoration, atomic?: boolean): void;
  // Reveals only with the caret on the marker itself, so list ordinals update at once.
  hideMarkerTight(from: number, to: number, deco?: Decoration, atomic?: boolean): void;
  // Add and mark atomic (collapsed widgets): motion snaps to the edge, which reveals the source.
  addAtomic(deco: Decoration, from: number, to: number): void;
  // Inside a widget already emitted this pass: skips nodes orphaned by a lezer early close.
  coveredByBlock(pos: number): boolean;
  // Fence lines already hidden by the DirectiveMark renderer. A post-pass hides the rest (lezer closes
  // some early inside columns/tabs).
  readonly fenceLineStarts: Set<number>;
  // Footnote aggregation, non-null only on read-only surfaces.
  readonly footnotes: DocFootnotes | null;
}

// What renderers need of a node; @lezer's SyntaxNodeRef satisfies it without depending on
// @lezer/common.
export interface RenderNode {
  readonly name: string;
  readonly from: number;
  readonly to: number;
  readonly node: { readonly parent: { readonly name: string; readonly parent: { readonly name: string } | null } | null };
}

export interface BlockRenderer {
  match(name: string): boolean;
  // `false` skips the node's children.
  enter(node: RenderNode, ctx: RenderCtx): void | boolean;
}

// A surface nobody types into: the source characters serve no one there.
const readsRendered = (state: EditorState): boolean => state.readOnly && !isSourceMode(state);
// Source shown as text on a read surface, without the highlighter's colour.
const sourcePlainMark = Decoration.mark({ class: "cm-lp-source-plain" });

const RENDERERS: BlockRenderer[] = [
  {
    // Heading line styling. The HeaderMark child is hidden by its own renderer.
    match: (n) => /^ATXHeading[1-6]$/.test(n),
    enter: (node, ctx) => {
      const level = Number(/([1-6])$/.exec(node.name)![1]);
      ctx.add(headingLine(level), ctx.state.doc.lineAt(node.from).from);
    },
  },
  {
    match: (n) => n === "HeaderMark",
    enter: (node, ctx) => {
      // Include the trailing space so the heading text is not indented.
      let to = node.to;
      if (ctx.state.doc.sliceString(to, to + 1) === " ") to += 1;
      ctx.hideMarker(node.from, to);
    },
  },
  { match: (n) => n === "StrongEmphasis", enter: (node, ctx) => ctx.add(strongMark, node.from, node.to) },
  { match: (n) => n === "Emphasis", enter: (node, ctx) => ctx.add(emphasisMark, node.from, node.to) },
  { match: (n) => n === "EmphasisMark", enter: (node, ctx) => ctx.hideMarker(node.from, node.to) },
  // GFM strikethrough: style the run, hide the "~~" delimiters.
  { match: (n) => n === "Strikethrough", enter: (node, ctx) => ctx.add(strikeMark, node.from, node.to) },
  { match: (n) => n === "StrikethroughMark", enter: (node, ctx) => ctx.hideMarker(node.from, node.to) },
  // Highlight: style the run, hide the `==` delimiters.
  { match: (n) => n === "Highlight", enter: (node, ctx) => ctx.add(highlightMark, node.from, node.to) },
  { match: (n) => n === "HighlightMark", enter: (node, ctx) => ctx.hideMarker(node.from, node.to) },
  // `[^label]`: numbered jump on read surfaces, superscript with hidden delimiters when editing.
  {
    match: (n) => n === "FootnoteRef",
    enter: (node, ctx) => {
      if (ctx.footnotes) {
        const label = footnoteRefLabelD(ctx.state.doc.sliceString(node.from, node.to));
        ctx.add(Decoration.replace({ widget: new FootnoteRefWidget(ctx.footnotes.numbers.get(label) ?? null) }), node.from, node.to);
        return;
      }
      ctx.add(footnoteRefMark, node.from, node.to);
      ctx.hideMarker(node.from, node.from + 2); // `[^`
      ctx.hideMarker(node.to - 1, node.to); // `]`
    },
  },
  // Definition: hidden on read surfaces (shown at the end), muted and editable otherwise.
  { match: (n) => n === "FootnoteDef", enter: (node, ctx) => {
    if (ctx.footnotes) {
      const line = ctx.state.doc.lineAt(node.from);
      const to = Math.min(line.to + 1, ctx.state.doc.length); // with the newline, so the line collapses
      if (to > line.from) ctx.add(Decoration.replace({ block: true }), line.from, to);
      return false; // block-hidden, so skip children
    }
    ctx.add(footnoteDefLine, ctx.state.doc.lineAt(node.from).from);
  } },
  // On a surface nobody types into, a backslash escape or line break shows without its backslash. While
  // editing the backslash stays, because the caret needs it.
  { match: (n) => n === "Escape", enter: (node, ctx) => {
    if (!readsRendered(ctx.state)) return;
    ctx.hideMarker(node.from, node.from + 1);
    ctx.add(sourcePlainMark, node.from + 1, node.to);
  } },
  { match: (n) => n === "HardBreak", enter: (node, ctx) => {
    if (readsRendered(ctx.state) && ctx.state.doc.sliceString(node.from, node.from + 1) === "\\") ctx.hideMarker(node.from, node.from + 1);
  } },
  { match: (n) => n === "InlineCode", enter: (node, ctx) => ctx.add(inlineCodeMark, node.from, node.to) },
  {
    match: (n) => n === "FencedCode",
    enter: (node, ctx) => {
      const doc = ctx.state.doc;
      // A macro fence (```mermaid …) renders via the registry instead of tinting.
      const lang = fenceLang(doc.lineAt(node.from).text);
      const macro = lang ? findFenceMacro(lang) : undefined;
      if (macro) {
        const from = doc.lineAt(node.from).from;
        const to = doc.lineAt(Math.max(node.from, Math.min(node.to, doc.length) - 1)).to;
        // Source mode shows the raw fence. A fence macro never auto-reveals otherwise.
        if (isSourceMode(ctx.state)) return;
        // Folded: the fold placeholder owns the range, otherwise the block widget does.
        if (isFolded(ctx.state, from, to)) return;
        // Macros are atoms and never auto-reveal on the cursor (that causes height and overshoot bugs).
        const active = ctx.state.field(macroRenderActiveField, false);
        // Fence macros with an inline editUI mount it when render-active.
        if (macro.editUI?.present === "inline" && active && active.from <= from && active.to >= to && !ctx.state.readOnly) {
          // The lang lets the editUI preview render the diagram.
          ctx.addAtomic(Decoration.replace({ widget: new EditableEditUIWidget(from, to, fenceBody(doc, node.from, node.to), macro.editUI, (b) => "```" + lang + "\n" + b + "\n```", ctx.macroTheme, macro.tier, true, lang ?? undefined), block: true }), from, to);
          return;
        }
        if (active && !macro.richEditUI && active.from <= from && active.to >= to) return; // entered → source
        // Text diagram fences reveal raw on caret-in, plus the rich-editor pill (Live, editable).
        if (macro.editUI?.present === "inline" && !ctx.state.readOnly && blockRevealed(ctx.state, from, to)) {
          addRawPillContext(ctx, from, to);
          ctx.add(Decoration.widget({ widget: new MacroRawRichuiPill(from, enterMacroAt, "fence-richui-enter"), side: -1 }), from);
          return; // raw source shows (no widget), and the fence lines stay editable markdown
        }
        // The fence's `align=` attribute (default center) sets the widget alignment.
        const fenceAlign = isDiagramFence(lang!) ? (parseFenceLine(doc.lineAt(node.from).text)?.align ?? "center") : "center";
        ctx.addAtomic(Decoration.replace({ widget: new MacroWidget(macro, fenceBody(doc, node.from, node.to), macro.foldable ?? true, lang!, atomSelected(ctx.state, from, to), ctx.macroTheme, 0, 0, 0, null, null, fenceAlign), block: true }), from, to);
        return;
      }
      const first = doc.lineAt(node.from).number;
      const last = doc.lineAt(Math.min(node.to, doc.length)).number;
      // Fence info attributes (title / showLineNumbers / {ranges}).
      const info = parseFenceLine(doc.lineAt(node.from).text);
      const hl = new Set<number>();
      if (info?.highlight) for (const [a, b] of info.highlight) for (let x = a; x <= b; x++) hl.add(x);
      // Tint code lines only. Source mode stays raw, and these ctx.add() calls are not otherwise gated.
      const srcMode = isSourceMode(ctx.state);
      // The header on the first line needs the body and last code line, so collect them first.
      const codeLines: string[] = [];
      let lastCodeLine = -1;
      for (let n = first + 1; n <= last; n++) {
        const lt = doc.line(n).text;
        const tt = lt.trimStart();
        if (tt.startsWith("```") || tt.startsWith("~~~")) break; // closing fence
        codeLines.push(lt);
        lastCodeLine = n;
      }
      const codeBody = codeLines.join("\n");
      const headed = !!(info && (info.title || info.lang));
      let codeIdx = 0; // 1-based, fences excluded
      for (let n = first; n <= last; n++) {
        const line = doc.line(n);
        const t = line.text.trimStart();
        if (t.startsWith("```") || t.startsWith("~~~")) {
          // The header replaces the info string inline (reveal on cursor) without being atomic. Any info string gets it,
          // so raw attributes never show as text.
          const fence = n === first ? line.text.match(/^(\s*)([`~]+)/) : null;
          const infoStart = fence ? line.from + fence[0].length : line.to;
          // The opening line is the top of the code card. Padding, not margin, so CM measures the height.
          if (n === first && !srcMode) {
            let head = headed ? "cm-lp-code-head" : "cm-lp-code-head cm-lp-code-head-bare";
            if (lastCodeLine < 0) head += " cm-lp-code-head-only";
            ctx.add(Decoration.line({ attributes: { class: head } }), line.from);
          }
          if (n === first && info && infoStart < line.to) {
            // Header with title/lang and a copy button.
            ctx.hideMarker(infoStart, line.to, Decoration.replace({ widget: new FenceHeaderWidget(info.lang, info.title, codeBody, !srcMode) }), false);
          } else if (n === first && !srcMode && !lineRevealed(ctx.state, line.from)) {
            // A plain ``` fence still gets a copy button.
            ctx.add(Decoration.widget({ widget: new FenceHeaderWidget("", undefined, codeBody, true), side: 1 }), line.from);
          }
          continue;
        }
        codeIdx++;
        // Source mode: no code-block decoration at all, like every other macro.
        if (srcMode) continue;
        // Same base card for every fence. Title, numbers and highlight go on top.
        let cls = "cm-lp-code-line";
        const attrs: Record<string, string> = {};
        if (info?.showLineNumbers) { cls += " cm-lp-code-numbered"; attrs["data-linenum"] = String(codeIdx); }
        if (hl.has(codeIdx)) cls += " cm-lp-code-hl";
        // The header line owns the top corners. The first code line adds the inset and the last closes the box.
        if (n === first + 1) cls += headed ? " cm-lp-code-first" : " cm-lp-code-first cm-lp-code-first-bare";
        if (n === lastCodeLine) cls += " cm-lp-code-last";
        attrs.class = cls;
        ctx.add(Decoration.line({ attributes: attrs }), line.from);
      }
    },
  },
  { match: (n) => n === "CodeMark", enter: (node, ctx) => ctx.hideMarker(node.from, node.to) },
  {
    // ::: directive: the body stays Markdown, so only draw the box. Unknown names stay raw.
    match: (n) => n === "Directive",
    enter: (node, ctx) => {
      const doc = ctx.state.doc;
      // lezer early-closes `::::tabs` at an inner `::::columns` close and orphans later tabs, so skip nodes
      // inside an emitted widget.
      if (ctx.coveredByBlock(node.from)) return false;
      const open = parseDirectiveOpen(doc.lineAt(node.from).text);
      // :::column / :::tab reach here only in frame-and-descend mode: transparent frame, children reveal
      // individually.
      if (open && (open.name === "column" || open.name === "tab") && !isSourceMode(ctx.state)) {
        const first = doc.lineAt(node.from);
        const lastLine = doc.lineAt(Math.max(node.from, Math.min(node.to, doc.length) - 1));
        const box = Decoration.line({ attributes: { class: open.name === "column" ? "cm-lp-column-frame" : "cm-lp-tab-frame" } });
        for (let n = first.number; n <= lastLine.number; n++) ctx.add(box, doc.line(n).from);
        return; // descend
      }
      // Unknown directive types fall back to a `note` callout (Obsidian-compatible).
      const macro = open ? (findDirectiveMacro(open.name) ?? noteCalloutMacro) : undefined;
      if (!macro) return;
      // The range comes from the resolver: lezer's `node.to` is truncated on an early close.
      const resolved = directiveMacroAt(ctx.state, node.from);
      const blockFrom = resolved ? resolved.from : node.from;
      const blockTo = resolved ? resolved.to : node.to;
      const first = doc.lineAt(blockFrom);
      const lastLine = doc.lineAt(Math.max(blockFrom, Math.min(blockTo, doc.length) - 1));
      // Source mode: raw, no widget or box.
      if (isSourceMode(ctx.state)) return;
      if (macro.liveRender) {
        // Block directive: an atom widget. :::table is entered explicitly. columns/tabs reveal the whole block
        // while the caret is inside.
        const from = first.from;
        const to = lastLine.to;
        // Render-active :::table gets the grid editor, vim included: the HTML is not hand-typeable.
        const active = ctx.state.field(macroRenderActiveField, false);
        // Inline editUI, checked before the legacy richEditUI. No built-in directive declares one yet.
        if (macro.editUI?.present === "inline" && active && active.from <= from && active.to >= to && !ctx.state.readOnly) {
          const editBody: string[] = [];
          for (let n = first.number + 1; n < lastLine.number; n++) editBody.push(doc.line(n).text);
          // The verbatim fence keeps `::::columns`' colon count.
          const openLine = first.text; const closeMark = openLine.match(/^\s*([`~:]+)/)?.[1] ?? ':::';
          ctx.addAtomic(Decoration.replace({ widget: new EditableEditUIWidget(from, to, editBody.join("\n"), macro.editUI, (b) => `${openLine}\n${b}\n${closeMark}`, ctx.macroTheme, macro.tier), block: true }), from, to);
          return false; // the inline editor owns the block
        }
        if (macro.richEditUI?.present === "inline" && active && active.from <= from && active.to >= to && !ctx.state.readOnly) {
          // Raw source when asked for, or when the grid could not hold the table.
          if (active.raw || !tableSourceEditable(doc.sliceString(from, to))) return false;
          ctx.addAtomic(Decoration.replace({ widget: new EditableTableWidget(from, to, doc.sliceString(from, to)), block: true }), from, to);
          return false; // skip inner nodes: the inline editor owns the block
        }
        if (macro.revealOnCursor && directiveRevealed(ctx.state, open!.name, from, to)) {
          // A caret in the container's own structure reveals it raw; inside a nested macro, draw a frame and
          // descend so only the child reveals.
          if (!caretInNestedMacro(ctx.state, from, to)) return false;
          const frameCls = open!.name === "tabs" ? "cm-lp-tabs-frame" : "cm-lp-columns-frame";
          const box = Decoration.line({ attributes: { class: frameCls } });
          for (let n = first.number; n <= lastLine.number; n++) ctx.add(box, doc.line(n).from);
          return; // descend
        }
        const parts: string[] = [];
        for (let n = first.number + 1; n < lastLine.number; n++) parts.push(doc.line(n).text);
        // Nested tagging base and this container's nested state.
        const bodyFrom = first.number + 1 <= doc.lines ? doc.line(first.number + 1).from : from;
        const nsf = ctx.state.field(nestedSelectionField, false);
        const nestedSel = nsf && nsf.nested.from >= from && nsf.nested.to <= to ? nsf : null;
        const nef = ctx.state.field(nestedEditActiveField, false);
        const nestedEdit = nef && nef.nested.from >= from && nef.nested.to <= to ? nef : null;
        // The slot-edit state targeting this container, if any.
        const sef = ctx.state.field(slotEditField, false);
        const slotEdit = sef && sef.container.from === from ? sef : null;
        // WYSIWYG draws edit buttons on nested slots. Part of eq() so a mode switch rebuilds.
        const wysiwygNested = (open!.name === "columns" || open!.name === "tabs") && ctx.state.facet(displayMode) === "wysiwyg";
        // `:::table{align=center|right}`; anything else is left. Other macros default to center.
        const dirAlign: FenceAlign = open!.name === "table"
          ? (open!.attrs?.align === "center" || open!.attrs?.align === "right" ? open!.attrs!.align as FenceAlign : "left")
          : "center";
        ctx.addAtomic(Decoration.replace({ widget: new MacroWidget({ liveRender: macro.liveRender, richEditUI: macro.richEditUI, editUI: macro.editUI }, parts.join("\n"), false, open!.name, atomSelected(ctx.state, from, to), ctx.macroTheme, from, to, bodyFrom, nestedSel, nestedEdit, dirAlign, wysiwygNested, slotEdit), block: true }), from, to);
        return macro.revealOnCursor ? false : undefined;
      }
      if (macro.collapsible) {
        // Explicit entry opens the panel editUI, never raw (Source mode is the raw path), so check first.
        const dActive = ctx.state.field(macroRenderActiveField, false);
        if (macro.editUI?.present === "inline" && dActive && !dActive.raw && dActive.from <= first.from && dActive.to >= lastLine.to && !ctx.state.readOnly) {
          const blockSrc = doc.sliceString(first.from, lastLine.to);
          ctx.addAtomic(Decoration.replace({ widget: new EditableEditUIWidget(first.from, lastLine.to, blockSrc, macro.editUI, (b) => b, ctx.macroTheme, macro.tier), block: true }), first.from, lastLine.to);
          return false; // the inline editor owns the block
        }
        if (!blockRevealed(ctx.state, first.from, lastLine.to)) {
          // Collapsed details: one "▸ summary" bar over the block. A selection reveal falls through to raw.
          const dBody: string[] = [];
          for (let n = first.number + 1; n < lastLine.number; n++) dBody.push(doc.line(n).text);
          ctx.addAtomic(Decoration.replace({ widget: new DetailsSummaryWidget(open!.label ?? "Details", dBody.join("\n"), first.from), block: true }), first.from, lastLine.to);
          return false;
        }
      }
      if (macro.containerClass) {
        // A render-active callout editUI owns the whole `:::type[label]…:::` so it can change type and label.
        const cActive = ctx.state.field(macroRenderActiveField, false);
        if (macro.editUI?.present === "inline" && cActive && cActive.from <= first.from && cActive.to >= lastLine.to && !ctx.state.readOnly) {
          const blockSrc = doc.sliceString(first.from, lastLine.to);
          ctx.addAtomic(Decoration.replace({ widget: new EditableEditUIWidget(first.from, lastLine.to, blockSrc, macro.editUI, (b) => b, ctx.macroTheme, macro.tier), block: true }), first.from, lastLine.to);
          return false; // the inline editor owns the block
        }
        // A typed callout is a panel widget until the caret enters.
        if (macro.icon && !blockRevealed(ctx.state, first.from, lastLine.to)) {
          const bodyParts: string[] = [];
          for (let n = first.number + 1; n < lastLine.number; n++) bodyParts.push(doc.line(n).text);
          ctx.addAtomic(
            Decoration.replace({ widget: new CalloutWidget(macro.containerClass, macro.icon, open!.label ?? "", bodyParts.join("\n"), atomSelected(ctx.state, first.from, lastLine.to)), block: true }),
            first.from,
            lastLine.to,
          );
          return false; // skip children: the panel owns the block
        }
        // Box decorations for revealed callouts/details, todo and plain containers. A revealed icon callout is
        // plain source: the panel style over raw lines looks broken.
        if (!macro.icon) {
          const box = Decoration.line({ attributes: { class: macro.containerClass } });
          // [label] becomes a header via ::before(attr(data-label)).
          const openLine = open!.label
            ? Decoration.line({ attributes: {
                class: `${macro.containerClass} cm-lp-directive-label`,
                'data-label': open!.label ?? '',
              } })
            : box;
          ctx.add(openLine, first.from);
          for (let n = first.number + 1; n <= lastLine.number; n++) ctx.add(box, doc.line(n).from);
        }
        // todo progress ring, only when there are task lines.
        if (macro.name === "todo") {
          let bodyTxt = "";
          for (let n = first.number + 1; n < lastLine.number; n++) bodyTxt += doc.line(n).text + "\n";
          const { done, total } = countTasks(bodyTxt);
          // No task lines: show the empty label.
          if (bodyTxt.trim() === "") {
            ctx.add(Decoration.widget({ widget: new MacroEmptyLabelWidget(macroPlaceholder(macro, "empty-edit")), side: 1 }), first.to);
          }
          if (total > 0) ctx.add(Decoration.widget({ widget: new TodoRingWidget(done, total), side: 1 }), first.to);
          // Unwrap button in the header (editable surface, shown on hover).
          if (!ctx.state.readOnly) ctx.add(Decoration.widget({ widget: new TodoDemoteWidget(first.from), side: 1 }), first.to);
          // Block-centred icon (the ::before one is suppressed in callout-icons.css).
          ctx.add(Decoration.widget({ widget: new TodoIconWidget(lastLine.number - first.number + 1, done, total), side: 1 }), first.to);
          // first/last classes for rounded corners.
          ctx.add(Decoration.line({ attributes: { class: "cm-lp-todo-first" } }), first.from);
          ctx.add(Decoration.line({ attributes: { class: "cm-lp-todo-last" } }), lastLine.from);
        }
        // Raw editing shows the rich-editor pill; macroRawLead anchors it.
        if (blockRevealed(ctx.state, first.from, lastLine.to) && ctx.state.facet(displayMode) === "live" && !ctx.state.readOnly) {
          addRawPillContext(ctx, first.from, lastLine.to);
          ctx.add(Decoration.widget({ widget: new MacroRawRichuiPill(first.from, enterMacroAt, "callout-richui-enter"), side: -1 }), first.from);
        }
      }
    },
  },
  // `:::` fence lines show raw while the directive is edited: a fully replaced line collapses and j/k
  // skips it. Otherwise hidden, not atomically (a whole-line atom cannot be landed on).
  { match: (n) => n === "DirectiveMark", enter: (node, ctx) => {
    const dir = directiveMacroAt(ctx.state, node.from);
    // Only for this directive itself, not a nested child.
    if (dir && directiveRevealed(ctx.state, dir.name, dir.from, dir.to) && !caretInNestedMacro(ctx.state, dir.from, dir.to)) return;
    ctx.fenceLineStarts.add(ctx.state.doc.lineAt(node.from).from); // lezer hid this fence line
    ctx.hideMarker(node.from, node.to, undefined, false);
  } },
  {
    // Blockquote: a left bar and muted block. The ">" markers hide until the cursor reaches the line.
    match: (n) => n === "Blockquote",
    enter: (node, ctx) => {
      const first = ctx.state.doc.lineAt(node.from).number;
      const last = ctx.state.doc.lineAt(Math.min(node.to, ctx.state.doc.length)).number;
      for (let i = first; i <= last; i++) ctx.add(quoteLine, ctx.state.doc.line(i).from);
    },
  },
  {
    match: (n) => n === "QuoteMark",
    enter: (node, ctx) => {
      // Include the trailing space so the quoted text is not indented.
      let to = node.to;
      if (ctx.state.doc.sliceString(to, to + 1) === " ") to += 1;
      ctx.hideMarker(node.from, to);
    },
  },
  {
    // GFM task checkbox: replace `[ ]`/`[x]` with a real checkbox; raw markers reveal on cursor.
    match: (n) => n === "TaskMarker",
    enter: (node, ctx) => {
      const checked = ctx.state.doc.sliceString(node.from + 1, node.from + 2).toLowerCase() === "x";
      // Disabled only without a toggle control: published view and Reading both allow toggling.
      const disabled = !ctx.state.facet(checkboxControl);
      ctx.hideMarker(node.from, node.to, checkbox(checked, node.from, disabled));
    },
  },
  {
    match: (n) => n === "ListMark",
    enter: (node, ctx) => {
      const list = node.node.parent?.parent?.name; // ListItem -> Bullet/OrderedList
      // Bullet glyph or ordinal per level, both from listDepth.
      const level = listDepth(node);
      // hideMarkerTight, so the right marker appears at once on nest or continue.
      if (list === "BulletList") {
        ctx.hideMarkerTight(node.from, node.to, Decoration.replace({ widget: new BulletWidget(level) }));
      } else if (list === "OrderedList") {
        ctx.hideMarkerTight(node.from, node.to, Decoration.replace({ widget: new OrderedWidget(level, orderedOrdinal(node)) }));
      }
    },
  },
  {
    // The sanitized destination goes in data-href; unsafe or missing ones are not clickable.
    match: (n) => n === "Link",
    enter: (node, ctx) => {
      const src = ctx.state.doc.sliceString(node.from, node.to);
      // wks-attachment link: an inline chip (reveals on caret) or a standalone card (explicit entry only).
      const aRef = parseAttachmentLinkRef(src);
      if (aRef) {
        const line = ctx.state.doc.lineAt(node.from);
        if (line.text.trim() === src.trim()) {
          const active = ctx.state.field(macroRenderActiveField, false);
          if (active && active.from <= node.from && active.to >= node.to) return; // revealed → raw markdown
          ctx.addAtomic(
            Decoration.replace({ widget: new AttachmentCardWidget(aRef.id, aRef.name, atomSelected(ctx.state, node.from, node.to)), block: true }),
            node.from,
            node.to,
          );
          return;
        }
        if (lineRevealed(ctx.state, node.from)) return; // caret on the line → raw markdown
        ctx.addAtomic(Decoration.replace({ widget: new AttachmentChipWidget(aRef.id, aRef.name) }), node.from, node.to);
        return;
      }
      // A bare `[text]` is literal CommonMark text, so render it plain as the reader does.
      const href = linkHref(src);
      if (!href) {
        // The highlighter colours even a bare `[text]` blue; override with the body colour.
        ctx.add(Decoration.mark({ class: "cm-lp-link-plain" }), node.from, node.to);
        return;
      }
      // Body mention chip; links to the member card only on member surfaces.
      const memberId = mentionMemberId(href);
      if (memberId) {
        const member = ctx.state.facet(memberStatusResolver) != null;
        ctx.add(Decoration.mark(member
          ? { class: "cm-lp-link cm-lp-mention", attributes: { "data-href": href, "data-member-id": memberId } }
          : { class: "cm-lp-mention", attributes: { "data-member-id": memberId } }), node.from, node.to);
        return;
      }
      ctx.add(Decoration.mark({ class: "cm-lp-link", attributes: { "data-href": href } }), node.from, node.to);
    },
  },
  { match: (n) => n === "LinkMark", enter: (node, ctx) => {
    // Hide `[ ]` only for links that render as one.
    const p = asTree(node).parent;
    if (p?.name === "Link") {
      const src = ctx.state.doc.sliceString(p.from, p.to);
      if (!linkHref(src) && !parseAttachmentLinkRef(src)) return; // bare shortcut → keep [ ] visible
    }
    ctx.hideMarker(node.from, node.to);
  } },
  {
    // Hide a URL only when it is a link's destination; a bare autolink or URL-as-text must stay visible.
    // safeHref decides clickability.
    match: (n) => n === "URL",
    enter: (node, ctx) => {
      // Destination follows `(`; link text follows `[`; otherwise a bare autolink.
      const inLink = node.node.parent?.name === "Link";
      const isDestination = inLink && ctx.state.doc.sliceString(Math.max(0, node.from - 1), node.from) === "(";
      if (isDestination) { ctx.hideMarker(node.from, node.to); return; }
      if (!inLink) { // bare autolink → clickable
        const href = linkHref(ctx.state.doc.sliceString(node.from, node.to));
        if (href) ctx.add(Decoration.mark({ class: "cm-lp-link", attributes: { "data-href": href } }), node.from, node.to);
      }
    },
  },
  {
    // Thematic break as a divider. An atomic whole line is unlandable, so treat it as a 1-line block.
    match: (n) => n === "HorizontalRule",
    enter: (node, ctx) => {
      if (lineRevealed(ctx.state, node.from)) return; // editing → raw ***, no rule
      ctx.add(hrLine, ctx.state.doc.lineAt(node.from).from);
      ctx.addAtomic(hide, node.from, node.to);
    },
  },
  {
    // GFM table → HTML table; raw when the cursor is inside.
    match: (n) => n === "Table",
    enter: (node, ctx) => {
      const doc = ctx.state.doc;
      const from = doc.lineAt(node.from).from;
      // lezer's Table absorbs following paragraph lines; clip to the pipe rows or j/k skips them.
      const startLine = doc.lineAt(node.from).number;
      const nodeEndLine = doc.lineAt(Math.max(node.from, Math.min(node.to, doc.length) - 1)).number;
      let endLine = startLine;
      for (let n = startLine; n <= nodeEndLine; n++) { if (doc.line(n).text.includes("|")) endLine = n; else break; }
      const to = doc.line(endLine).to;
      // Raw while the cursor is inside. An explicit open mounts the table editor in every mode and wins over
      // the raw reveal.
      const active = ctx.state.field(macroRenderActiveField, false);
      const editable = tableSourceEditable(doc.sliceString(from, to));
      if (active && !active.raw && editable && active.from <= from && active.to >= to && !ctx.state.readOnly) {
        // Otherwise falls through to raw pipes.
        ctx.addAtomic(Decoration.replace({ widget: new EditableTableWidget(from, to, doc.sliceString(from, to)), block: true }), from, to);
        return;
      }
      if (rangeRevealed(ctx.state, from, to)) {
        // Rich-editor pill on the raw state (Live only).
        if (editable && ctx.state.facet(displayMode) === "live") {
          addRawPillContext(ctx, from, to);
          ctx.add(Decoration.widget({ widget: new MacroRawRichuiPill(from, openTableEditing, "table-richui-enter"), side: -1 }), from);
        }
        return;
      }
      ctx.addAtomic(Decoration.replace({ widget: new TableWidget(doc.sliceString(from, to)), block: true }), from, to);
    },
  },
  {
    // Only our attachment refs become <img>; other image syntax stays raw (no arbitrary external images).
    match: (n) => n === "Image",
    enter: (node, ctx) => {
      const src = ctx.state.doc.sliceString(node.from, node.to);
      const ref = parseImageRef(src);
      if (!ref) return; // not our ref: leave raw
      const line = ctx.state.doc.lineAt(node.from);
      const standalone = line.text.trim() === src.trim();
      if (standalone) {
        // A standalone image reveals only on explicit entry.
        const active = ctx.state.field(macroRenderActiveField, false);
        if (active && active.from <= node.from && active.to >= node.to) return; // revealed → raw markdown
        ctx.addAtomic(
          Decoration.replace({ widget: new StandaloneImageWidget(ref.id, ref.alt, ref.align, atomSelected(ctx.state, node.from, node.to)), block: true }),
          node.from,
          node.to,
        );
        return;
      }
      // Inline image: reveals on caret landing and stays in flow.
      if (lineRevealed(ctx.state, node.from)) return;
      ctx.addAtomic(Decoration.replace({ widget: new ImageWidget(ref.id, ref.alt, !!node.node.parent && node.node.parent.name === "Link") }), node.from, node.to);
    },
  },
];

function buildDecorations(state: EditorState, themeOverride?: MacroTheme): {
  decorations: DecorationSet;
  atomic: DecorationSet;
  blocks: { from: number; to: number }[];
} {
  const all: Range<Decoration>[] = [];
  const hidden: Range<Decoration>[] = [];
  // Collapsed replaces the caret cannot land on; blockEntry redirects vertical motion into them.
  const blocks: { from: number; to: number }[] = [];
  const ctx: RenderCtx = {
    state,
    macroTheme: themeOverride ?? currentMacroTheme(), // effect payload on a theme switch, else the DOM

    add: (deco, from, to = from) => all.push(deco.range(from, to)),
    hideMarker: (from, to, deco = hide, atomic = true) => {
      if (from >= to) return;
      if (lineRevealed(state, from)) return;
      all.push(deco.range(from, to));
      // Inline markers are atomic; whole-line ones are not.
      if (atomic) hidden.push(hide.range(from, to));
    },
    // Reveals only with the caret on the marker, so a new ordinal or glyph shows while typing "1. ".
    hideMarkerTight: (from, to, deco = hide, atomic = true) => {
      if (from >= to) return;
      if (rangeRevealed(state, from, to)) return;
      all.push(deco.range(from, to));
      if (atomic) hidden.push(hide.range(from, to));
    },
    addAtomic: (deco, from, to) => {
      if (from >= to) return;
      all.push(deco.range(from, to));
      hidden.push(hide.range(from, to));
      blocks.push({ from, to });
    },
    // lezer's early close can leave orphaned inner siblings inside an emitted widget.
    coveredByBlock: (pos) => blocks.some((b) => pos >= b.from && pos < b.to),
    fenceLineStarts: new Set<number>(),
    footnotes: state.readOnly ? collectDocFootnotes(state) : null, // aggregate on read surfaces only
  };

  // Frontmatter renders as a tag-chip atom; raw on caret-in or Source. Runs before the tree walk so the
  // hr/setext renderers skip it.
  {
    const fmr = parseFrontmatterRange(state.doc.toString());
    if (fmr && fmr.to > fmr.from && !isSourceMode(state) && !blockRevealed(state, fmr.from, fmr.to)) {
      ctx.addAtomic(
        Decoration.replace({ widget: new FrontmatterWidget(state.doc.sliceString(fmr.from, fmr.to), !state.readOnly, atomSelected(state, fmr.from, fmr.to)), block: true }),
        fmr.from, fmr.to,
      );
    }
  }

  syntaxTree(state).iterate({
    enter: (node) => {
      // Node names are exclusive; a renderer returning false skips the children.
      for (const r of RENDERERS) if (r.match(node.name)) return r.enter(node, ctx) === false ? false : undefined;
    },
  });

  // After lezer's early close some fences are not DirectiveMark nodes and would show raw, so hide any
  // the resolver knows that fenceLineStarts lacks.
  for (const dir of resolveDirectiveRanges(state.doc.toString())) {
    // Same rule as DirectiveMark.
    if (directiveRevealed(state, dir.name, dir.from, dir.to) && !caretInNestedMacro(state, dir.from, dir.to)) continue; // editing this block → raw fences
    const openLine = state.doc.lineAt(dir.from);
    if (!ctx.fenceLineStarts.has(openLine.from) && openLine.from < openLine.to) ctx.hideMarker(openLine.from, openLine.to, undefined, false);
    if (dir.closed) {
      const closeLine = state.doc.lineAt(Math.min(dir.to, state.doc.length));
      if (!ctx.fenceLineStarts.has(closeLine.from) && closeLine.from < closeLine.to) ctx.hideMarker(closeLine.from, closeLine.to, undefined, false);
    }
  }

  // Append the footnote section on read surfaces.
  if (ctx.footnotes) {
    const fn = ctx.footnotes;
    const items = [
      ...fn.order.map((label) => { const d = fn.defRange.get(label)!; return { n: fn.numbers.get(label)!, from: d.from, to: d.to, refPos: fn.refFirstPos.get(label) ?? null, unref: false }; }),
      ...fn.unreferenced.map((label) => { const d = fn.defRange.get(label)!; return { n: 0, from: d.from, to: d.to, refPos: null, unref: true }; }),
    ];
    const key = items.map((it) => `${it.n}:${it.from}:${it.to}`).join("|");
    all.push(Decoration.widget({ widget: new FootnoteSectionWidget(key, items), side: 1, block: true }).range(state.doc.length));
  }

  return {
    decorations: Decoration.set(all, true),
    // Coalesce adjacent hidden ranges: CM only skips positions strictly inside a range, so isolated 1-char
    // markers would cost several presses to cross `](url)` in WYSIWYG.
    atomic: Decoration.set(coalesceRanges(hidden), true),
    blocks,
  };
}

// Input may be unsorted.
function coalesceRanges(ranges: readonly Range<Decoration>[]): Range<Decoration>[] {
  if (ranges.length <= 1) return ranges.slice();
  const sorted = ranges.slice().sort((a, b) => a.from - b.from || a.to - b.to);
  const out: Range<Decoration>[] = [];
  let from = sorted[0]!.from, to = sorted[0]!.to;
  for (let i = 1; i < sorted.length; i++) {
    const r = sorted[i]!;
    if (r.from <= to) to = Math.max(to, r.to); // touching or overlapping → extend the run
    else { out.push(hide.range(from, to)); from = r.from; to = r.to; }
  }
  out.push(hide.range(from, to));
  return out;
}

// A StateField because block decorations cannot come from a ViewPlugin. Provides decorations,
// atomicRanges and the block ranges for blockEntry.
export const livePreview = StateField.define<{ decorations: DecorationSet; atomic: DecorationSet; blocks: { from: number; to: number }[] }>({
  create: (state) => buildDecorations(state),
  update: (value, tr) => {
    if (tr.docChanged || tr.selection) return buildDecorations(tr.state);
    // Parsing continues asynchronously with no doc or selection change, so rebuild when the tree object
    // changes or blocks past the parse frontier stay plain text.
    if (treeChanged(tr)) return buildDecorations(tr.state);
    // vim toggle: a reconfigure that changes reveal gating.
    if (tr.startState.facet(vimEnabled) !== tr.state.facet(vimEnabled)) return buildDecorations(tr.state);
    // So does a display mode switch.
    if (tr.startState.facet(displayMode) !== tr.state.facet(displayMode)) return buildDecorations(tr.state);
    // Fold toggles and nested selection/edit change rendering without a doc or selection change.
    for (const e of tr.effects) if (e.is(foldEffect) || e.is(unfoldEffect) || e.is(setMacroRenderActive) || e.is(setNestedSelection) || e.is(setNestedEditActive) || e.is(setSlotEditActive)) return buildDecorations(tr.state);
    // Theme change.
    for (const e of tr.effects) if (e.is(redrawMacros)) return buildDecorations(tr.state, e.value); // rebuild with the effect's theme (not the stale DOM)
    return value;
  },
  provide: (f) => [
    EditorView.decorations.from(f, (v) => v.decorations),
    EditorView.atomicRanges.of((view) => view.state.field(f).atomic),
  ],
});

// Atom motion: each block decoration is one stop. atomicRanges would skip a widget entirely, so the
// caret is redirected to its near edge. Macros stay rendered; tables and images reveal. Multi-line
// jumps are left alone. Display-only.
let lastVerticalStep = false;
export const motionKeyTracker: Extension = Prec.highest(
  EditorView.domEventHandlers({
    keydown(e) {
      lastVerticalStep = e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "j" || e.key === "k";
      return false; // never consume: vim/CM still handle the key
    },
    mousedown() {
      lastVerticalStep = false;
      return false;
    },
  }),
);

// Redirect for a one-line vertical step (dir ±1, 1-based lines), or null:
//   - on an atom: step to the line just outside;
//   - stepping into or past one: land on its near edge ("into" covers EOF/BOF);
//   - a tall atom between old and new: clamp to the adjacent line.
export function atomMotionTarget(
  oldLine: number, newLine: number, dir: 1 | -1,
  atoms: ReadonlyArray<{ first: number; last: number }>, totalLines: number,
): number | null {
  for (const { first, last } of atoms) {
    if (oldLine >= first && oldLine <= last) { // on the atom: step off
      const t = dir === 1 ? last + 1 : first - 1;
      return t >= 1 && t <= totalLines && t !== oldLine ? t : null;
    }
    if (dir === 1 && oldLine === first - 1 && newLine >= first) return first; // down into or past
    if (dir === -1 && oldLine === last + 1 && newLine <= last) return last;   // up into or past
  }
  const adj = oldLine + dir; // overshoot clamp
  if (adj >= 1 && adj <= totalLines && newLine !== adj) {
    const lo = Math.min(oldLine, newLine), hi = Math.max(oldLine, newLine);
    const crossed = atoms.some(({ first, last }) => first >= lo && last <= hi && !(oldLine >= first && oldLine <= last));
    // A hidden-marker line (a ```lang fence) can make down overshoot, so clamp multi-line steps.
    if (crossed || Math.abs(newLine - oldLine) > 1) return adj;
  }
  return null;
}

// Lets math.ts contribute display-math atoms without a circular import.
export const motionAtomProvider = Facet.define<(state: EditorState) => ReadonlyArray<{ from: number; to: number }>>({});

// A block with the caret strictly inside is revealed and moves line by line, so it is dropped from the
// atoms. The test is by line: on the first or last line it stays an atom, or parking at the last
// line's start would make k and j behave differently.
export function motionAtomsForCaret(
  blocks: ReadonlyArray<{ from: number; to: number }>,
  head: number,
  lineNo: (pos: number) => number,
): { from: number; to: number }[] {
  const hLine = lineNo(head);
  return blocks.filter((b) => !(hLine > lineNo(b.from) && hLine < lineNo(b.to))).map((b) => ({ from: b.from, to: b.to }));
}

// Inline atoms (chip, inline image) share their line with text. They must be skipped like hidden runs,
// or vim h/l would take one dead press per character.
export function isInlineAtom(doc: CmText, b: { from: number; to: number }): boolean {
  const lf = doc.lineAt(b.from);
  if (doc.lineAt(b.to).number !== lf.number) return false; // multi-line → block
  const before = doc.sliceString(lf.from, b.from);
  const after = doc.sliceString(b.to, lf.to);
  return before.trim().length > 0 || after.trim().length > 0;
}

// A collapsed atom hides its source, so the caret may only rest at `from`, the last line's start or
// `to`. Elsewhere a vim edit (`x` after a search into a :::table) changes invisible text. Returns the
// rest to snap to, or null.
export function atomCaretRest(
  blocks: ReadonlyArray<{ from: number; to: number }>,
  head: number,
  lineStartOf: (pos: number) => number,
): number | null {
  for (const b of blocks) {
    if (head <= b.from || head >= b.to) continue;
    if (head === lineStartOf(b.to)) return null; // last line (entered from below)
    return b.from;
  }
  return null;
}

// Snap an empty caret out of hidden source. Reads the new state, since an entered reveal macro has left
// `blocks`.
export const atomHiddenCaretGuard: Extension = EditorState.transactionFilter.of((tr) => {
  if (tr.docChanged || !tr.selection) return tr;
  const sel = tr.newSelection;
  if (sel.ranges.length !== 1 || !sel.main.empty) return tr;
  const st = tr.state;
  const blocks = (st.field(livePreview, false)?.blocks ?? []).filter((b) => !isInlineAtom(st.doc, b));
  if (!blocks.length) return tr;
  const rest = atomCaretRest(blocks, sel.main.head, (p) => st.doc.lineAt(p).from);
  if (rest == null) return tr;
  return [tr, { selection: EditorSelection.cursor(rest), sequential: true }];
});

export const blockEntry: Extension = EditorState.transactionFilter.of((tr) => {
  if (tr.docChanged || !tr.selection) return tr;
  if (tr.newSelection.ranges.length > 1) return tr; // keep a blockwise vim selection
  // Inline atoms' lines are ordinary prose.
  const baseBlocks = (tr.startState.field(livePreview, false)?.blocks ?? []).filter((b) => !isInlineAtom(tr.startState.doc, b));
  // Block atoms not being edited, plus provider atoms (math).
  const blocks = motionAtomsForCaret(baseBlocks, tr.startState.selection.main.head, (p) => tr.startState.doc.lineAt(p).number);
  for (const provide of tr.startState.facet(motionAtomProvider)) for (const r of provide(tr.startState)) blocks.push(r);
  if (!blocks.length) return tr;
  const oldSel = tr.startState.selection.main;
  const newSel = tr.newSelection.main;
  // Caret motion only.
  if (!newSel.empty && newSel.anchor === oldSel.anchor) return tr;
  const doc = tr.startState.doc;
  const oldHead = oldSel.head;
  const newHead = newSel.head;
  if (newHead === oldHead) return tr;
  const oldLine = doc.lineAt(oldHead).number;
  const newLine = doc.lineAt(newHead).number;
  const dir = newHead < oldHead ? -1 : 1;
  // One-line keys only, so gg/G/} are never redirected:
  //   - on an atom: step off;
  //   - stepping onto or past one: land on its near edge.
  if (lastVerticalStep) {
    const atoms = blocks.map((b) => ({ first: doc.lineAt(b.from).number, last: doc.lineAt(b.to).number }));
    const target = atomMotionTarget(oldLine, newLine, dir as 1 | -1, atoms, doc.lines);
    if (target !== null) return { selection: EditorSelection.cursor(doc.line(target).from), scrollIntoView: true };
  }
  return tr;
});

// WYSIWYG: CM only pushes a caret strictly inside an atomic range, so a one-char step can stop on a
// hidden run's boundary. Snap across the whole run, for moves and Shift-extension. Vim is always off here.
export const wysiwygInlineSkip: Extension = EditorState.transactionFilter.of((tr) => {
  if (tr.docChanged || !tr.selection) return tr;
  if (tr.newSelection.ranges.length > 1) return tr; // keep a blockwise vim selection
  if (tr.startState.facet(displayMode) !== "wysiwyg") return tr;
  const oldHead = tr.startState.selection.main.head;
  const newSel = tr.newSelection.main;
  const newHead = newSel.head;
  if (Math.abs(newHead - oldHead) !== 1) return tr; // single-char steps only
  const atomic = tr.startState.field(livePreview, false)?.atomic;
  if (!atomic) return tr;
  const dir = newHead > oldHead ? 1 : -1;
  let target: number | null = null;
  atomic.between(newHead, newHead, (from, to) => {
    if (dir > 0 && newHead === from) target = to;        // entering a run from its left edge → far edge
    else if (dir < 0 && newHead === to) target = from;   // entering from its right edge
    else if (newHead > from && newHead < to) target = dir > 0 ? to : from; // defensive: strictly inside
    if (target !== null) return false;
  });
  if (target === null || target === newHead) return tr;
  return {
    selection: newSel.empty ? EditorSelection.cursor(target) : EditorSelection.range(newSel.anchor, target),
    scrollIntoView: true,
  };
});

// dd/yy on atoms are in vim-atom.ts, which also keeps the register right for `p`.

// Explicit macro entry (Ctrl+Enter or click). True if a macro was entered.

// Container entry point → the slot island the click path opens, counting children as
// mountSlotEditIsland does.
function enterDeclaredSlot(view: EditorView, dir: { from: number; to: number; macro: { enter?(src: MacroSource, ctx?: { anchor: number }): { from: number; to: number } | null } }): boolean {
  const src = view.state.doc.sliceString(dir.from, dir.to);
  // Display state is keyed by body offset.
  const nl = src.indexOf("\n");
  const target = dir.macro.enter?.(asMacroSource(src), nl < 0 ? undefined : { anchor: dir.from + nl + 1 });
  if (!target) return false;
  const abs = dir.from + target.from;
  const kids = resolveDirectiveRanges(view.state.doc.toString())
    .filter((r) => r.from > dir.from && r.to <= dir.to)
    .sort((a, b) => a.from - b.from);
  const direct = kids.filter((k) => !kids.some((o) => o !== k && o.from < k.from && o.to >= k.to)); // skip grandchildren
  const index = direct.findIndex((k) => abs >= k.from && abs <= k.to);
  if (index < 0) return false;
  view.dispatch({ effects: setSlotEditActive.of({ container: { from: dir.from, to: dir.to }, index }) });
  return true; // the island focuses itself, so do not focus the outer view
}

// Whether a peer is co-editing the macro at `macroFrom`. Inline rich UIs write straight to Y.Text and
// would overwrite a peer's ephemeral co-edit doc, so reveal source (which merges) instead. The
// Excalidraw modal has its own room.
function peerEditingMacroAt(view: EditorView, macroFrom: number): boolean {
  const coHost = view.state.facet(coEditHost);
  return coHost ? isPeerEditingIsland(coHost.awareness, String(macroFrom)) : false;
}

export function enterMacroAt(view: EditorView, pos: number, raw = false): boolean {
  if (view.state.readOnly) return false;
  const tbl = tableBlockAt(view.state, pos);
  if (tbl) {
    // The table grid writes minimal diffs to Y.Text and merges, so no occupancy check.
    return openTableEditing(view, pos); // pipe or :::table
  }
  const fence = macroFenceAt(view.state, pos);
  if (fence) {
    if (fence.macro.richEditUI?.present === "modal") {
      openMacroModal(view, fence.macro, () => fence.from, currentMacroTheme()); // modal: exempt
    } else {
      // raw=true reveals source, raw=false opens the editUI (source if a peer is co-editing).
      const rawEff = raw || peerEditingMacroAt(view, fence.from);
      view.dispatch({ selection: EditorSelection.cursor(fence.from), effects: setMacroRenderActive.of({ from: fence.from, to: fence.to, raw: rawEff }) });
      view.focus();
    }
    return true;
  }
  let dir = directiveMacroAt(view.state, pos);
  if (!dir) {
    // An atomSelectable block rests the caret on its edge, so retry from inside.
    const b = view.state.field(livePreview, false)?.blocks?.find((bl) => pos >= bl.from && pos <= bl.to);
    if (b) dir = directiveMacroAt(view.state, Math.min(b.from + 1, view.state.doc.length));
  }
  if (dir) {
    // Containers declare where entering lands. Tabs use the visible tab and columns the first one.
    if (dir.macro.enter && enterDeclaredSlot(view, dir)) return true;
    // A peer is co-editing: reveal source.
    view.dispatch({ selection: EditorSelection.cursor(dir.from), effects: setMacroRenderActive.of({ from: dir.from, to: dir.to, raw: peerEditingMacroAt(view, dir.from) || undefined }) });
    view.focus();
    return true;
  }
  // A standalone image has no rich editor: reveal raw.
  const img = imageBlockAt(view.state, pos);
  if (img) {
    view.dispatch({ selection: EditorSelection.cursor(img.from), effects: setMacroRenderActive.of({ from: img.from, to: img.to, raw: true }) });
    view.focus();
    return true;
  }
  // Same for an attachment card.
  const att = attachmentBlockAt(view.state, pos);
  if (att) {
    view.dispatch({ selection: EditorSelection.cursor(att.from), effects: setMacroRenderActive.of({ from: att.from, to: att.to, raw: true }) });
    view.focus();
    return true;
  }
  return false;
}

// Ctrl+Enter: enter the macro atom at the caret.
//
// Explicit promote of a plain task list to :::todo: wraps the block in one edit, caret in `[]`. Skipped
// inside a directive.
const PROMOTE_TASK_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]/;
export function promoteTaskListToTodo(view: EditorView): boolean {
  if (view.state.readOnly) return false;
  const { state } = view;
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  if (!PROMOTE_TASK_RE.test(line.text)) return false;
  if (directiveMacroAt(state, head)) return false; // no double-wrap
  let first = line.number;
  let last = line.number;
  while (first > 1 && PROMOTE_TASK_RE.test(state.doc.line(first - 1).text)) first--;
  while (last < state.doc.lines && PROMOTE_TASK_RE.test(state.doc.line(last + 1).text)) last++;
  const from = state.doc.line(first).from;
  const to = state.doc.line(last).to;
  const body = state.doc.sliceString(from, to);
  view.dispatch({
    changes: { from, to, insert: `:::todo[]\n${body}\n:::` },
    selection: { anchor: from + ":::todo[".length }, // caret inside the [] for the title
    userEvent: "input.promote",
  });
  view.focus();
  return true;
}

// Demote :::todo back to a task list. The title is dropped.
export function demoteTodoToTaskList(view: EditorView, pos: number): boolean {
  if (view.state.readOnly) return false;
  const dir = directiveMacroAt(view.state, pos);
  if (!dir || dir.name !== "todo") return false;
  view.dispatch({
    changes: { from: dir.from, to: dir.to, insert: dir.body },
    selection: { anchor: dir.from },
    userEvent: "input.demote",
  });
  view.focus();
  return true;
}

// The atomSelectable embed at `pos`, or null. Ctrl+Enter retargets it. Raw stays in Source mode.
function atomSelectableEmbedAt(state: EditorState, pos: number): string | null {
  let dir = directiveMacroAt(state, pos);
  if (!dir) {
    const b = state.field(livePreview, false)?.blocks?.find((bl) => pos >= bl.from && pos <= bl.to);
    if (b) dir = directiveMacroAt(state, Math.min(b.from + 1, state.doc.length));
  }
  if (!dir) return null;
  const m = findDirectiveMacro(dir.name);
  return m?.revealOnCursor && m.atomSelectable ? dir.name : null;
}

// Focus the table grid at `from`, retrying a frame later if not mounted.
function focusTableGrid(view: EditorView, from: number, retry = true): void {
  for (const el of Array.from(view.contentDOM.querySelectorAll<HTMLElement>(".cm-lp-table-edit"))) {
    let p: number;
    try { p = view.posAtDOM(el); } catch { continue; }
    if (p !== from) continue;
    el.querySelector<HTMLElement>("table")?.focus({ preventScroll: true });
    return;
  }
  if (retry) requestAnimationFrame(() => focusTableGrid(view, from, false));
}

export function enterMacroCommand(view: EditorView): boolean {
  // A selected nested macro: open its editUI.
  const nsel = view.state.field(nestedSelectionField, false);
  if (nsel && enterNestedMacroAt(view, nsel)) return true;
  // A selected embed-page: retarget.
  const embedName = atomSelectableEmbedAt(view.state, view.state.selection.main.head);
  const embedSeam = embedName === "embed-page" ? view.state.facet(pageEmbedPicker) : embedName === "embed-external" ? view.state.facet(embedUrlPrompt) : null;
  if (embedName && embedSeam) {
    changeEmbedTarget(view, () => view.state.selection.main.head, embedName);
    return true;
  }
  // A table: open the grid and focus it.
  const tb = tableBlockAt(view.state, view.state.selection.main.head);
  if (tb && openTableEditing(view, tb.from)) {
    focusTableGrid(view, tb.from);
    return true;
  }
  // Otherwise reveal raw source.
  if (enterMacroAt(view, view.state.selection.main.head, true)) return true;
  // No macro, but a plain task list: promote it to :::todo.
  return promoteTaskListToTodo(view);
}

// Follow data-href: plain click on read-only, Cmd/Ctrl-click in the editor. New tab, noopener.
export const linkClicks = EditorView.domEventHandlers({
  click(e, view) {
    const el = (e.target as HTMLElement | null)?.closest?.(".cm-lp-link") as HTMLElement | null;
    const href = el?.getAttribute("data-href");
    if (!href) return false;
    if (!view.state.readOnly && !e.metaKey && !e.ctrlKey) return false;
    window.open(href, "_blank", "noopener,noreferrer");
    e.preventDefault();
    return true;
  },
});

// Reading reuses the editing DOM, so its styles key on a mode class on the root.
const readingModeClass: Extension = EditorView.editorAttributes.of((view): Record<string, string> | null =>
  view.state.facet(displayMode) === "reading" ? { class: "cm-lp-mode-reading" } : null);

const livePreviewBaseTheme = EditorView.baseTheme({
  // Tint over block atoms, whose opaque surface hides .cm-selectionBackground.
  ".cm-lp-atom-insel": { position: "relative" },
  ".cm-lp-atom-insel::after": {
    content: "''", position: "absolute", inset: "0", pointerEvents: "none", zIndex: "3",
    background: "color-mix(in srgb, var(--accent, #4ea1ff) 18%, transparent)", borderRadius: "6px",
  },
  // Mention chip. `-inert`: not a member. `-unseen`: a member who cannot view the page.
  ".cm-lp-mention": { background: "color-mix(in srgb, var(--accent, #4ea1ff) 14%, transparent)", borderRadius: "4px", padding: "0 0.15em", textDecoration: "none" },
  ".cm-lp-mention.cm-lp-mention-inert": { background: "transparent", color: "inherit", padding: "0" },
  ".cm-lp-mention.cm-lp-mention-unseen": { opacity: "0.6", textDecorationLine: "underline", textDecorationStyle: "dotted" },
  ".cm-lp-strong": { fontWeight: "700" },
  ".cm-lp-emphasis": { fontStyle: "italic" },
  // Matches <mark> in callout-icons.css.
  ".cm-lp-highlight": { background: "color-mix(in srgb, var(--accent, #4ea1ff) 22%, transparent)", borderRadius: "2px", padding: "0 0.1em" },
  ".cm-lp-strike": { textDecoration: "line-through", opacity: "0.75" },
  // Match the footnote styles in callout-icons.css.
  ".cm-lp-footnote-ref": { verticalAlign: "super", fontSize: "0.75em", color: "var(--link, #4ea1ff)", lineHeight: "1" },
  ".cm-lp-footnote-def": { fontSize: "0.9em", opacity: "0.8" },
  // `:::tagged` / `:::children` render as a plain bullet list without box chrome.
  ".cm-lp-backlinks": { margin: "0.3em 0" },
  ".cm-lp-backlinks-label": { fontSize: "0.85em", fontWeight: "600", color: "var(--fg-dim, #888)", marginBottom: "0.3em" },
  ".cm-lp-backlinks-list": { listStyle: "disc", margin: "0", padding: "0 0 0 1.4em" },
  ".cm-lp-backlinks-list li": { margin: "0.1em 0" },
  // Padding only, following the block widget height rule.
  ".cm-lp-frontmatter": { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "0.4em", padding: "0.35em 0.2em 0.6em", borderBottom: "1px solid var(--border)" },
  ".cm-lp-frontmatter-label": { fontSize: "0.75em", color: "var(--fg-dim)", textTransform: "uppercase", letterSpacing: "0.04em" },
  ".cm-lp-frontmatter-chip": { display: "inline-flex", alignItems: "center", gap: "0.25em", fontSize: "0.8em", lineHeight: "1.6", padding: "0 0.55em", borderRadius: "999px", background: "var(--panel-2)", color: "var(--fg)" },
  ".cm-lp-frontmatter-remove": { border: "none", background: "none", cursor: "pointer", color: "var(--fg-dim)", padding: "0 0.1em", fontSize: "1em", lineHeight: "1" },
  ".cm-lp-frontmatter-remove:hover": { color: "var(--fg)" },
  ".cm-lp-frontmatter-empty": { fontSize: "0.8em", color: "var(--fg-dim)" },
  // Find/replace on design tokens (CM defaults clash in dark mode).
  ".cm-panels": { background: "var(--panel)", color: "var(--fg)", border: "none" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
  ".cm-panel.cm-search": { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "0.3em", padding: "0.4em 0.6em", fontSize: "0.85em" },
  ".cm-panel.cm-search input, .cm-panel.cm-search button": { font: "inherit" },
  ".cm-panel.cm-search input": { background: "var(--panel-2)", color: "var(--fg)", border: "1px solid var(--border)", borderRadius: "5px", padding: "0.15em 0.45em", outline: "none" },
  ".cm-panel.cm-search input:focus-visible": { borderColor: "var(--accent)" },
  ".cm-panel.cm-search button.cm-button": { background: "var(--panel-2)", color: "var(--fg)", border: "1px solid var(--border)", borderRadius: "5px", padding: "0.15em 0.6em", cursor: "pointer", backgroundImage: "none" },
  ".cm-panel.cm-search button.cm-button:hover": { background: "var(--panel-3)" },
  ".cm-panel.cm-search label": { display: "inline-flex", alignItems: "center", gap: "0.25em", color: "var(--fg-dim)" },
  ".cm-panel.cm-search [name=close]": { color: "var(--fg-dim)", cursor: "pointer" },
  ".cm-searchMatch": { background: "color-mix(in srgb, var(--accent) 28%, transparent)", outline: "1px solid color-mix(in srgb, var(--accent) 45%, transparent)" },
  ".cm-searchMatch-selected": { background: "color-mix(in srgb, var(--accent) 55%, transparent)" },
  ".cm-lp-frontmatter-input": { border: "none", outline: "none", background: "transparent", font: "inherit", fontSize: "0.8em", color: "var(--fg)", minWidth: "6em", flex: "0 1 auto" },
  // Tag-suggest popup (replaces the native datalist).
  ".cm-lp-fm-inputrow": { position: "relative", display: "inline-flex", alignItems: "center", gap: "0.15em", flex: "0 1 auto" },
  ".cm-lp-fm-suggest-trigger": { border: "none", background: "none", cursor: "pointer", color: "var(--fg-dim)", padding: "0 0.1em", lineHeight: "1", display: "inline-flex", alignItems: "center" },
  ".cm-lp-fm-suggest-trigger:hover": { color: "var(--fg)" },
  ".cm-lp-fm-suggest": {
    position: "absolute", top: "100%", left: "0", zIndex: "30", marginTop: "2px",
    minWidth: "12em", maxHeight: "14em", overflowY: "auto",
    display: "flex", flexDirection: "column", padding: "0.25em",
    background: "var(--popover, var(--panel))", color: "var(--fg)",
    border: "1px solid var(--border)", borderRadius: "var(--radius-md, 8px)",
    boxShadow: "var(--shadow-md, 0 8px 24px rgba(0,0,0,0.28))",
  },
  ".cm-lp-fm-suggest-item": {
    border: "none", background: "none", cursor: "pointer", textAlign: "left",
    font: "inherit", fontSize: "0.8em", color: "var(--fg)",
    padding: "0.25em 0.5em", borderRadius: "5px", whiteSpace: "nowrap",
  },
  ".cm-lp-fm-suggest-item:hover": { background: "var(--panel-2)" },
  ".cm-lp-fm-suggest-active": { background: "color-mix(in srgb, var(--accent) 14%, transparent)" },
  ".cm-lp-backlinks-item": { color: "var(--link, #4ea1ff)", textDecoration: "none", cursor: "pointer" },
  ".cm-lp-backlinks-item:hover": { textDecoration: "underline" },
  ".cm-lp-backlinks-empty": { fontSize: "0.85em", color: "var(--fg-dim, #888)", fontStyle: "italic", padding: "0.2em 0" },
  ".cm-lp-inline-code": {
    fontFamily: "var(--font-code)", // code face
    background: "var(--wks-inline-code-bg, rgba(127,127,127,0.18))", // shared value token
    borderRadius: "var(--wks-inline-code-radius, 3px)",
    padding: "0 3px",
  },
  ".cm-lp-source-plain, .cm-lp-source-plain span": { color: "inherit !important" },
  ".cm-lp-link": { color: "var(--link, #4ea1ff)", textDecoration: "underline" }, // semantic token
  // A bare `[text]` is plain text, and the nested highlighter span must inherit too.
  ".cm-lp-link-plain, .cm-lp-link-plain span": { color: "inherit !important", textDecoration: "none !important" },
  // Dead internal link: struck through and dimmed, layered over cm-lp-link.
  ".cm-lp-link-dead": { textDecoration: "line-through", color: "var(--fg-dim, #8a8f98)", cursor: "pointer" },
  // Links are click-to-open in the read-only render.
  ".cm-content[contenteditable=false] .cm-lp-link[data-href]": { cursor: "pointer" },
  // Auto internal links use a subtler dotted underline than authored links.
  ".cm-lp-title-link": { color: "var(--link-auto, #83c092)", textDecoration: "underline dotted", cursor: "pointer" }, // tokenized (light/dark)
  // Headings use the prose font explicitly.
  ".cm-lp-h": { fontWeight: "700", lineHeight: "1.3", fontFamily: "var(--font-body)" },
  // Sizes and spacing are shared custom properties (styles/prose.css) with .wks-prose.
  ".cm-lp-h1": { fontSize: "var(--wks-prose-h1, 1.8em)" },
  ".cm-lp-h2": { fontSize: "var(--wks-prose-h2, 1.5em)" },
  ".cm-lp-h3": { fontSize: "var(--wks-prose-h3, 1.3em)" },
  ".cm-lp-h4": { fontSize: "var(--wks-prose-h4, 1.15em)" },
  ".cm-lp-h5": { fontSize: "var(--wks-prose-h5, 1.05em)" },
  ".cm-lp-h6": { fontSize: "var(--wks-prose-h6, 1em)", opacity: "0.85" },
  // Code card: header bar on the opening line, bordered lines, last line closes the box. Padding only, so
  // CM measures real heights. Tokens are shared with .cm-lp-fence-card.
  ".cm-lp-code-line": {
    fontFamily: "var(--font-code)", // code face
    background: "var(--wks-code-bg, rgba(127,127,127,0.12))", // shared value token (prose.css)
    borderLeft: "1px solid var(--wks-code-border, var(--border, #888))",
    borderRight: "1px solid var(--wks-code-border, var(--border, #888))",
    paddingLeft: "var(--wks-code-pad-x, 14px)", paddingRight: "var(--wks-code-pad-x, 14px)",
  },
  ".cm-lp-code-head": {
    fontFamily: "var(--font-ui)", fontSize: "0.8em", lineHeight: "2.25", color: "var(--fg-dim, #888)",
    background: "var(--wks-code-header-bg, rgba(127,127,127,0.17))",
    border: "1px solid var(--wks-code-border, var(--border, #888))",
    borderRadius: "var(--wks-code-radius, 6px) var(--wks-code-radius, 6px) 0 0",
    paddingLeft: "var(--wks-code-pad-x, 14px)", paddingRight: "6px",
  },
  // Nothing to name: a plain strip holding the corner controls.
  ".cm-lp-code-head-bare": { background: "var(--wks-code-bg, rgba(127,127,127,0.12))", borderBottom: "none", lineHeight: "1.75" },
  ".cm-lp-code-head-only": { borderRadius: "var(--wks-code-radius, 6px)" }, // an empty fence: the bar is the whole card
  ".cm-lp-code-head .cm-lp-code-header": { fontSize: "inherit" }, // the head line already carries the small size
  ".cm-lp-code-header": {
    fontFamily: "var(--font-ui)", display: "inline-flex", width: "100%", boxSizing: "border-box",
    alignItems: "center", justifyContent: "space-between", gap: "2px", verticalAlign: "middle", fontSize: "0.8em",
  },
  ".cm-lp-code-tab": { display: "inline-block", minWidth: "0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  ".cm-lp-code-title": { color: "var(--fg)", fontWeight: "500" },
  ".cm-lp-code-lang": { color: "var(--fg-dim, #888)" },
  // Copy button, subtle until hovered.
  ".cm-lp-code-copy": {
    display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "pointer",
    marginLeft: "auto", // stay top-right even when there is no label (lang-less fence)
    padding: "0.25em", borderRadius: "5px", border: "1px solid transparent",
    background: "transparent", color: "var(--fg-dim, #888)", opacity: "0.7", transition: "opacity 120ms ease, background 120ms ease, color 120ms ease",
  },
  ".cm-lp-code-copy:hover": { opacity: "1", background: "var(--hover, rgba(128,128,128,0.16))", color: "var(--fg)" },
  ".cm-lp-code-copy:focus-visible": { opacity: "1", outline: "2px solid var(--accent, #4ea1ff)", outlineOffset: "1px" },
  ".cm-lp-code-copy.cm-lp-code-copied": { opacity: "1", color: "var(--accent, #4ea1ff)" },
  // Code settings button sits left of copy. Its auto margin pushes the pair to the right.
  ".cm-lp-code-settings-btn": {
    display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "pointer",
    marginLeft: "auto", padding: "0.25em", borderRadius: "5px", border: "1px solid transparent",
    background: "transparent", color: "var(--fg-dim, #888)", opacity: "0.7", transition: "opacity 120ms ease, background 120ms ease, color 120ms ease",
  },
  ".cm-lp-code-settings-btn:hover": { opacity: "1", background: "var(--hover, rgba(128,128,128,0.16))", color: "var(--fg)" },
  ".cm-lp-code-settings-btn:focus-visible": { outline: "2px solid var(--accent, #4ea1ff)", outlineOffset: "1px" },
  ".cm-lp-code-settings-btn + .cm-lp-code-copy": { marginLeft: "2px" }, // no second auto-margin
  // Separate properties so a one-line fence gets both insets.
  ".cm-lp-code-first": { paddingTop: "var(--wks-code-pad-y, 10px)" },
  ".cm-lp-code-first-bare": { paddingTop: "0" }, // the bare top strip above already is the inset
  ".cm-lp-code-last": {
    paddingBottom: "var(--wks-code-pad-y, 10px)",
    borderBottom: "1px solid var(--wks-code-border, var(--border, #888))",
    borderBottomLeftRadius: "var(--wks-code-radius, 6px)", borderBottomRightRadius: "var(--wks-code-radius, 6px)",
  },
  ".cm-lp-code-numbered": { paddingLeft: "calc(var(--wks-code-pad-x, 14px) + 2.4em)", position: "relative" },
  ".cm-lp-code-numbered::before": {
    content: "attr(data-linenum)", position: "absolute", left: "0", width: "2.4em", textAlign: "right",
    color: "var(--fg-dim, #888)", userSelect: "none", opacity: "0.7",
  },
  ".cm-lp-code-hl": { background: "color-mix(in srgb, var(--accent) 14%, transparent)", boxShadow: "inset 2px 0 0 var(--accent)" },
  ".cm-lp-quote": {
    borderLeft: "var(--wks-quote-border, 3px solid var(--border, #888))", // shared value token
    paddingLeft: "0.8em",
    color: "var(--fg-dim, #888)",
  },
  // Never zero the line height: a 0-height .cm-line breaks vertical motion. Draw the rule as a border.
  ".cm-lp-hr": {
    borderTop: "var(--wks-hr-border, 2px solid var(--border, #888))", // shared value token
  },
  ".cm-lp-bullet": { paddingRight: "0.25em" },
  // Ordered-list ordinal. Tabular digits keep widths aligned.
  ".cm-lp-ordinal": { paddingRight: "0.35em", fontVariantNumeric: "tabular-nums" },
  // Task checkbox, inline with the list text.
  ".cm-lp-checkbox": { verticalAlign: "middle", margin: "0 0.35em 0 0", cursor: "pointer", accentColor: "var(--accent)" },
  ".cm-lp-checkbox:disabled": { cursor: "default", opacity: "0.7" },
  // Padding only: this <table> is the widget root, and margin is missing from CM's height map.
  ".cm-lp-table": { borderCollapse: "collapse", padding: "0.4em 0", fontSize: "0.95em" },
  ".cm-lp-table th, .cm-lp-table td": {
    border: "var(--wks-table-cell-border, 1px solid var(--border, #444))", // shared value token
    padding: "var(--wks-table-cell-padding, 3px 8px)", // shared value token
    textAlign: "left",
    // `height` acts as a minimum in table layout.
    height: "1.8em",
    verticalAlign: "top",
    // Column widths and wrapping are in styles/prose.css, shared with the static surfaces.
  },
  // Token-driven header, readable in any theme.
  ".cm-lp-table th": { background: "var(--wks-table-th-bg, var(--panel-2, #f0f1f3))", color: "var(--fg)", fontWeight: "700" }, // shared value token
  ".cm-lp-image": { maxWidth: "100%", height: "auto", borderRadius: "4px", verticalAlign: "bottom" },
  // File attachments: inline chip, standalone card, sandboxed PDF frame. Padding only.
  ".cm-lp-attachment-chip": {
    display: "inline-flex", alignItems: "center", gap: "4px", padding: "0 6px",
    border: "1px solid var(--wks-border, rgba(128,128,128,.35))", borderRadius: "6px",
    background: "color-mix(in srgb, currentColor 6%, transparent)", whiteSpace: "nowrap",
    cursor: "pointer", // the chip reads as pressable (download, or zoom-in for a PDF)
  },
  ".cm-lp-attachment-chip:hover": {
    background: "color-mix(in srgb, currentColor 12%, transparent)",
    borderColor: "color-mix(in srgb, currentColor 50%, transparent)",
  },
  // Inline chips always download, so no zoom-in cursor.
  ".cm-lp-attachment-size": { opacity: "0.65", fontSize: "0.85em" },
  ".cm-lp-attachment-dl": {
    border: "none", background: "transparent", cursor: "pointer", padding: "0 2px",
    fontSize: "0.95em", lineHeight: "inherit", color: "inherit", opacity: "0.75",
  },
  ".cm-lp-attachment-dl:hover": { opacity: "1" },
  // Scoped to the header: an inline-PDF card has two targets (download, expand).
  ".cm-lp-attachment-card:hover .cm-lp-attachment-dl": { opacity: "1" },
  ".cm-lp-attachment-wrap": { padding: "2px 0" },
  ".cm-lp-attachment-card": {
    display: "flex", alignItems: "center", gap: "6px", padding: "8px 10px",
    border: "1px solid var(--wks-border, rgba(128,128,128,.35))", borderRadius: "8px",
    background: "color-mix(in srgb, currentColor 5%, transparent)",
  },
  ".cm-lp-attachment-name": { display: "inline-flex", alignItems: "center", gap: "4px", overflow: "hidden", minWidth: "0", flex: "1" },
  // A download card is clickable everywhere; :has() matches the click handler's condition.
  ".cm-lp-attachment-wrap:not(:has(.cm-lp-attachment-frame)) .cm-lp-attachment-card": { cursor: "pointer" },
  ".cm-lp-attachment-wrap:not(:has(.cm-lp-attachment-frame)) .cm-lp-attachment-card:hover": {
    background: "color-mix(in srgb, currentColor 11%, transparent)",
    borderColor: "color-mix(in srgb, currentColor 50%, transparent)",
  },
  // On an inline PDF card the header downloads. Zoom-in belongs to the preview.
  ".cm-lp-attachment-wrap:has(.cm-lp-attachment-frame) .cm-lp-attachment-card": { cursor: "pointer" },
  ".cm-lp-attachment-wrap:has(.cm-lp-attachment-frame) .cm-lp-attachment-card:hover": {
    background: "color-mix(in srgb, currentColor 11%, transparent)",
    borderColor: "color-mix(in srgb, currentColor 50%, transparent)",
  },
  // Relative box so the hover overlay can sit over the frame.
  ".cm-lp-attachment-framebox": { position: "relative", marginTop: "6px" },
  ".cm-lp-attachment-frame": {
    display: "block", width: "100%", height: "480px",
    border: "1px solid var(--wks-border, rgba(128,128,128,.35))", borderRadius: "8px", background: "#fff",
  },
  // The overlay captures the click, since the sandboxed iframe cannot bubble its own.
  ".cm-lp-attachment-expand": {
    position: "absolute", inset: "0", display: "flex", alignItems: "flex-start", justifyContent: "flex-end",
    padding: "8px", borderRadius: "8px", cursor: "zoom-in", opacity: "0", pointerEvents: "none",
    background: "color-mix(in srgb, #000 0%, transparent)", transition: "opacity 120ms, background 120ms",
  },
  // On preview hover only, so header and preview read as separate targets.
  ".cm-lp-attachment-framebox:hover .cm-lp-attachment-expand": {
    opacity: "1", pointerEvents: "auto", background: "color-mix(in srgb, #000 8%, transparent)",
  },
  ".cm-lp-attachment-expand-hint": {
    display: "inline-flex", alignItems: "center", justifyContent: "center", width: "26px", height: "26px",
    borderRadius: "6px", fontSize: "1.05em", lineHeight: "1",
    background: "var(--wks-panel, rgba(20,20,20,.82))", color: "var(--wks-fg, #fff)",
    border: "1px solid var(--wks-border, rgba(128,128,128,.4))",
  },
  // An image sharing its line with text is a line-height thumbnail. inline-block overrides Preflight's
  // `img { display: block }`.
  ".cm-lp-image-inline": { display: "inline-block", maxHeight: "1.6em", width: "auto", verticalAlign: "text-bottom" },
  // Centres a standalone image line. Dropped when the line reveals raw.
  ".cm-lp-img-center": { textAlign: "center" },
  // Macro wrap, relative for the fold button. Padding only: CM's measurement excludes margin, so a margin
  // would accumulate across widgets and drift motion.
  ".cm-lp-macro-wrap": { position: "relative", padding: "0.4em 0" },
  // No text I-beam on atom bodies.
  ".cm-lp-atom-body": { cursor: "default" },
  // Atom selection ring with a halo for non-blue tenant accents. Paint-only, so no layout change.
  ".cm-lp-atom-sel": { outline: "2px solid var(--accent, #4ea1ff)", outlineOffset: "1px", borderRadius: "4px", boxShadow: "0 0 0 5px color-mix(in srgb, var(--accent, #4ea1ff) 22%, transparent)" },
  // Hover outline on block macros. The ring wins over it.
  ".cm-lp-macro-wrap:hover:not(.cm-lp-atom-sel)": { outline: "1px solid var(--border, #888)", outlineOffset: "1px", borderRadius: "4px" },
  // No frame or ring on read-only surfaces.
  ".cm-content[contenteditable=\"false\"] .cm-lp-macro-wrap:hover, .cm-content[contenteditable=\"false\"] .cm-lp-atom-sel": { outline: "none", boxShadow: "none" },
  ".cm-lp-macro": { display: "block", overflowX: "auto" },
  // Diagram alignment. Only diagram wraps get a cm-lp-align-* class.
  ".cm-lp-align-center": { display: "flex", flexDirection: "column", alignItems: "center" },
  ".cm-lp-align-left": { display: "flex", flexDirection: "column", alignItems: "flex-start" },
  ".cm-lp-align-right": { display: "flex", flexDirection: "column", alignItems: "flex-end" },
  // External embed: responsive 16:9 sandboxed iframe.
  ".cm-lp-embed-frame": { display: "block", width: "100%", aspectRatio: "16 / 9", border: "1px solid var(--border, #3a3a3a)", borderRadius: "6px", background: "var(--panel, #1e1e1e)" },
  ".cm-lp-embed-degrade": { display: "inline-block", wordBreak: "break-all" },
  // Presence styling is in macro-presence-overlay.ts.
  // pointer-events:none on the SVG (not the container), since an SVG-internal click maps to no doc offset.
  // Disabled extension: a note above the source.
  ".cm-lp-macro-disabled-note": { color: "var(--muted, #888)", fontSize: "0.9em", paddingBottom: "0.3em" },
  ".cm-lp-macro-disabled-source": { margin: "0", whiteSpace: "pre-wrap", fontFamily: "var(--font-code)", fontSize: "0.9em" },
  ".cm-lp-mermaid svg": { maxWidth: "100%", height: "auto", pointerEvents: "none" },
  // Enlargeable figure: the outer box holds the button, an inner box scrolls. `contain: inline-size` keeps
  // the scroll box from widening .cm-content on phones.
  [`.cm-lp-macro.${FIGURE_CLASS}`]: { overflow: "visible" },
  [`.${FIGURE_CLASS}`]: { position: "relative", contain: "inline-size" },
  // Span the column so the button does not cover a label.
  [`.cm-lp-macro-wrap > .${FIGURE_CLASS}`]: { alignSelf: "stretch", display: "flex", flexDirection: "column", alignItems: "inherit" },
  ".cm-lp-figure-scroll": { maxWidth: "100%", overflowX: "auto", overflowY: "hidden" },
  ".cm-lp-figure-scroll > svg": { minWidth: "var(--wks-figure-min-width, 0)" }, // set by svg-intrinsic-size.ts
  // Read-only: the drawing takes the pointer. While editing it is inert so the press reaches the atom.
  "&.cm-lp-readonly .cm-lp-figure-scroll > svg": { pointerEvents: "auto", cursor: "zoom-in" },
  [`&.cm-lp-readonly .${FIGURE_CLASS} > img, &.cm-lp-readonly .cm-lp-image-inline`]: { cursor: "zoom-in" },
  "&.cm-lp-readonly .cm-lp-link .cm-lp-image-inline": { cursor: "pointer" },
  // Mermaid editUI: source pane (a CM6 mini-editor) beside a preview, stacking when narrow.
  ".cm-lp-mermaid-edit": { display: "flex", gap: "0.8em", alignItems: "flex-start", flexWrap: "wrap" },
  ".cm-lp-mermaid-edit-src": { flex: "1 1 16em", minWidth: "12em", border: "1px solid var(--border, #888)", borderRadius: "6px", overflow: "hidden", background: "var(--bg, #fff)", color: "var(--fg, inherit)" },
  ".cm-lp-mermaid-edit-preview": { flex: "1 1 16em", minWidth: "12em", display: "flex", alignItems: "center", justifyContent: "center", border: "1px dashed var(--border, #888)", borderRadius: "6px", padding: "0.5em", overflow: "auto" },
  // Plantuml editUI: same layout as mermaid.
  ".cm-lp-plantuml-edit": { display: "flex", gap: "0.8em", alignItems: "stretch", flexWrap: "wrap" },
  ".cm-lp-plantuml-edit-src": { flex: "1 1 16em", minWidth: "12em", minHeight: "8em", resize: "vertical", fontFamily: "var(--font-code, monospace)", fontSize: "0.85em", border: "1px solid var(--border, #888)", borderRadius: "6px", padding: "0.5em", background: "var(--bg, #fff)", color: "var(--fg, inherit)" },
  ".cm-lp-plantuml-edit-preview": { flex: "1 1 16em", minWidth: "12em", border: "1px dashed var(--border, #888)", borderRadius: "6px", padding: "0.5em", overflow: "auto" },
  // Callout editUI: a panel with a labelled field per control (Type / Header / Content).
  ".cm-lp-callout-edit": { display: "flex", flexDirection: "column", gap: "0.6em", padding: "0.6em", border: "1px solid var(--border, #888)", borderRadius: "8px", background: "var(--panel, var(--bg, #fff))" },
  ".cm-lp-callout-edit-title": { fontSize: "0.78em", fontWeight: "600", letterSpacing: "0.02em", color: "var(--fg-dim, #888)" },
  ".cm-lp-callout-edit-field": { display: "flex", flexDirection: "column", gap: "0.25em" },
  ".cm-lp-callout-edit-cap": { fontSize: "0.72em", fontWeight: "600", color: "var(--fg-dim, #888)" },
  // Type chip styles are in callout-icons.css, shared with the body-mounted badge menu.
  ".cm-lp-callout-edit-types": { display: "flex", gap: "0.4em", flexWrap: "wrap" },
  ".cm-lp-callout-edit-label": { width: "100%", boxSizing: "border-box", minWidth: "6em", fontSize: "0.85em", padding: "0.3em 0.5em", border: "1px solid var(--border, #888)", borderRadius: "6px", background: "var(--bg, #fff)", color: "var(--fg, inherit)" },
  ".cm-lp-callout-edit-body": { width: "100%", boxSizing: "border-box", minHeight: "5em", resize: "vertical", fontFamily: "var(--font-code, monospace)", fontSize: "0.85em", border: "1px solid var(--border, #888)", borderRadius: "6px", padding: "0.5em", background: "var(--bg, #fff)", color: "var(--fg, inherit)" },
  // The rule above covers the <textarea> fallback. The real body field is a borderless nested CM island, so
  // give it a box.
  ".cm-lp-callout-edit-field .cm-editor": { width: "100%", boxSizing: "border-box", minHeight: "5em", border: "1px solid var(--border, #888)", borderRadius: "6px", padding: "0.5em", background: "var(--bg, #fff)", color: "var(--fg, inherit)" },
  ".cm-lp-macro-error": {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
    color: "var(--danger, #c00)",
    background: "rgba(127,127,127,0.12)",
    borderRadius: "4px",
    padding: "0.4em 0.6em",
  },
  // Placed above the macro, because an <iframe> captures clicks regardless of z-index.
  ".cm-lp-macro-edit, .cm-lp-macro-align": {
    position: "absolute",
    top: "-1.5em", // above the content box, outside the iframe/widget, in the top margin
    // Same top offset for every edit affordance, so Live and WYSIWYG match.
    display: "inline-flex", // centres the Lucide SVG / the fold glyph
    alignItems: "center",
    justifyContent: "center",
    border: "1px solid var(--border, #888)",
    borderRadius: "4px",
    background: "var(--panel, #fff)",
    color: "var(--fg-dim, #888)",
    cursor: "pointer",
    fontSize: "0.8em",
    lineHeight: "1",
    padding: "2px 5px",
    opacity: "0",
    zIndex: "3", // above the rendered content
    pointerEvents: "auto",
    transition: "opacity 120ms",
  },
  // Top-left buttons share a flex row so they never overlap. Inert until shown: it floats over the previous
  // line, whose hover would otherwise trigger the wrap's. The layout pass gates the row (`cm-aff-shown`).
  ".cm-lp-macro-btnrow": { position: "absolute", top: "-1.5em", left: "0", display: "inline-flex", alignItems: "center", gap: "4px", zIndex: "3", pointerEvents: "none", opacity: "0", transition: "opacity 120ms", transform: "translate(var(--aff-dx-row, 0px), var(--aff-dy-row, 0px))" },
  // Shown by the layout pass, or by atom selection and table hover (rules below).
  ".cm-lp-macro-btnrow.cm-aff-shown, .cm-lp-macro-wrap.cm-lp-atom-sel > .cm-lp-macro-btnrow, .cm-lp-table-wrap:hover > .cm-lp-macro-btnrow, .cm-lp-table-edit:hover > .cm-lp-macro-btnrow, .cm-lp-table-wrap.cm-aff-focus > .cm-lp-macro-btnrow, .cm-lp-table-edit.cm-aff-focus > .cm-lp-macro-btnrow": { opacity: "1" },
  // Direct-child selectors, so a container never lights nested chrome.
  ".cm-lp-macro-wrap.cm-aff-focus > .cm-lp-macro-btnrow, .cm-lp-macro-wrap.cm-lp-atom-sel > .cm-lp-macro-btnrow": { pointerEvents: "auto" },
  // The same reveal rules for pipe tables' align row.
  ".cm-lp-table-wrap:hover > .cm-lp-macro-btnrow, .cm-lp-table-edit:hover > .cm-lp-macro-btnrow": { pointerEvents: "auto" },
  ".cm-lp-macro-btnrow > .cm-lp-macro-edit, .cm-lp-macro-btnrow > .cm-lp-macro-align": { position: "static", top: "auto", left: "auto" },
  // Standalone edit buttons also sit at the left edge.
  ".cm-lp-macro-edit": { left: "0" },
  // Segmented align control: a rounded pill of 3 buttons. The active side is accent-tinted.
  ".cm-lp-align-seg": { display: "inline-flex", border: "1px solid var(--border, #888)", borderRadius: "5px", overflow: "hidden", background: "var(--panel, var(--bg, #fff))", padding: "0" },
  ".cm-lp-align-seg-btn": { display: "inline-flex", alignItems: "center", justifyContent: "center", border: "none", borderRight: "1px solid var(--border, #8884)", background: "transparent", color: "var(--fg-dim, #888)", cursor: "pointer", padding: "2px 5px", lineHeight: "1" },
  ".cm-lp-align-seg-btn:last-child": { borderRight: "none" },
  ".cm-lp-align-seg-btn:hover": { background: "color-mix(in srgb, var(--fg-dim, #888) 14%, transparent)", color: "var(--fg, #222)" },
  ".cm-lp-align-seg-on": { background: "color-mix(in srgb, var(--accent, #4ea1ff) 20%, transparent)", color: "var(--accent, #4ea1ff)" },
  // The pipe-table wrap never scrolls. `.cm-lp-table-scroll` does (styles/prose.css).
  ".cm-lp-table-wrap": { position: "relative", width: "100%", maxWidth: "100%" },
  // Rich-editor pill on raw state, above the first revealed line. Must follow .cm-lp-macro-edit to win.
  ".cm-lp-macro-raw": { position: "relative" },
  // The offset is a CSS variable (`--aff-dy`) on a node CM does not rebuild, so no flicker.
  ".cm-lp-macro-richui-raw": { top: "-1.5em", left: "0", zIndex: "4", opacity: "0", pointerEvents: "none", display: "inline-flex", alignItems: "center", gap: "3px", padding: "1px 5px", transition: "opacity 120ms", transform: "translate(var(--aff-dx-pill, 0px), var(--aff-dy-pill, 0px))" },
  ".cm-lp-macro-richui-key": { fontSize: "0.72em", fontWeight: "600", letterSpacing: "0.02em" },
  // Direct-child `:has`, so an island's raw lines never light the outer pills. The layout pass shows and
  // places together.
  ".cm-lp-macro-raw .cm-lp-macro-richui-raw, .cm-lp-macro-richui-raw.cm-aff-shown": { opacity: "0.9", pointerEvents: "auto" },
  ".cm-lp-macro-richui-raw:hover": { opacity: "1", pointerEvents: "auto" },
  // Island chrome looks like top level.
  // Edit hint variant: adds the gap. Opacity stays 0 so hover/selection decide.
  ".cm-lp-macro-edit-hint": { gap: "3px" },
  ".cm-lp-callout-panel-editable:hover .cm-lp-callout-panel-edit": { opacity: "1" },
  // Callout type picker and chip styles are in callout-icons.css (the menu is on document.body).
  // Columns/tabs controls: `×` on the cell or tab button, trailing `＋`. The `×` is an SVG so it adds no
  // label text. margin 0 so flow spacing does not shift it.
  ".cm-lp-layout-item-remove": { margin: "0", position: "absolute", top: "2px", right: "2px", zIndex: "3", display: "inline-flex", alignItems: "center", justifyContent: "center", width: "1.4em", height: "1.4em", border: "1px solid color-mix(in srgb, var(--danger, #cf222e) 45%, transparent)", borderRadius: "4px", background: "var(--panel, #fff)", color: "var(--danger, #cf222e)", cursor: "pointer", fontSize: "0.85em", lineHeight: "1", padding: "0", opacity: "0", transition: "opacity 120ms, filter 120ms" },
  ".cm-lp-column:hover .cm-lp-layout-item-remove": { opacity: "1" },
  // Brighten on hover.
  ".cm-lp-layout-item-remove:hover": { filter: "brightness(1.3)", borderColor: "color-mix(in srgb, var(--danger, #cf222e) 70%, transparent)" },
  // Absolute, so no flow width.
  ".cm-lp-tab-remove": { position: "absolute", top: "50%", right: "0.15em", transform: "translateY(-50%)", zIndex: "3", display: "inline-flex", alignItems: "center", justifyContent: "center", width: "1.4em", height: "1.4em", border: "1px solid color-mix(in srgb, var(--danger, #cf222e) 45%, transparent)", borderRadius: "4px", background: "var(--panel, #fff)", color: "var(--danger, #cf222e)", cursor: "pointer", fontSize: "0.85em", lineHeight: "1", padding: "0", opacity: "0", pointerEvents: "none", transition: "opacity 120ms, filter 120ms" },
  ".cm-lp-tab:hover .cm-lp-tab-remove, .cm-lp-tabbar:hover .cm-lp-tab-remove": { opacity: "0.75", pointerEvents: "auto" },
  ".cm-lp-tab-remove:hover": { opacity: "1", filter: "brightness(1.3)" },
  // Inline tab-rename input: inherits the tab's face, with an accent underline.
  ".cm-lp-tab-rename-input": { font: "inherit", color: "var(--fg, inherit)", background: "transparent", border: "none", borderBottom: "1px solid var(--accent, #4ea1ff)", outline: "none", padding: "0", width: "auto", minWidth: "3em" },
  ".cm-lp-layout-item-add": { flex: "0 0 auto", alignSelf: "flex-start", display: "inline-flex", alignItems: "center", justifyContent: "center", width: "1.6em", height: "1.6em", border: "1px dashed var(--border, #888)", borderRadius: "4px", background: "transparent", color: "var(--fg-dim, #888)", cursor: "pointer", fontSize: "0.9em", lineHeight: "1", padding: "0", opacity: "0", transition: "opacity 120ms" },
  // Direct-child chains, so the ＋ lights only from its own container's state.
  ".cm-lp-macro-wrap:hover > .cm-lp-columns > .cm-lp-layout-item-add, .cm-lp-macro-wrap:hover > .cm-lp-tabs > .cm-lp-tabbar > .cm-lp-layout-item-add, .cm-lp-macro-wrap.cm-lp-atom-sel > .cm-lp-columns > .cm-lp-layout-item-add, .cm-lp-macro-wrap.cm-lp-atom-sel > .cm-lp-tabs > .cm-lp-tabbar > .cm-lp-layout-item-add": { opacity: "1" },
  // Slot-edit island: outline so that opening it does not move text.
  ".cm-lp-slot-edit-island": { flex: "1 1 0", minWidth: "0", outline: "1px solid var(--accent, #4ea1ff)", outlineOffset: "2px", borderRadius: "4px", background: "color-mix(in srgb, var(--accent, #4ea1ff) 4%, var(--panel, #fff))" },
  // overflow: visible so the -1.5em chrome floats above the island instead of being clipped.
  ".cm-lp-slot-edit-island .cm-scroller": { overflow: "visible" },
  // Shown on hover or selection. Direct children only.
  ".cm-lp-macro-wrap.cm-aff-focus > .cm-lp-macro-btnrow .cm-lp-macro-edit, .cm-lp-macro-wrap.cm-aff-focus > .cm-lp-macro-btnrow .cm-lp-macro-align, .cm-lp-macro-wrap.cm-aff-focus > .cm-lp-macro-edit, .cm-lp-macro-wrap.cm-aff-focus > .cm-lp-macro-align, .cm-lp-macro-wrap.cm-lp-atom-sel > .cm-lp-macro-btnrow .cm-lp-macro-edit, .cm-lp-macro-wrap.cm-lp-atom-sel > .cm-lp-macro-btnrow .cm-lp-macro-align, .cm-lp-macro-wrap.cm-lp-atom-sel > .cm-lp-macro-edit, .cm-lp-macro-wrap.cm-lp-atom-sel > .cm-lp-macro-align": { opacity: "1" },
  // Pipe table align segment, rendered or editing.
  ".cm-lp-table-wrap:hover > .cm-lp-macro-btnrow .cm-lp-macro-align, .cm-lp-table-edit:hover > .cm-lp-macro-btnrow .cm-lp-macro-align": { opacity: "1" },
  // Only one edit button while a nested slot is hovered.
  ".cm-lp-macro-wrap:has([data-mac-pos]:hover) > .cm-lp-macro-btnrow .cm-lp-macro-edit": { opacity: "0", pointerEvents: "none" },
  // Selected nested macro: accent ring and button on it, grey outline on its container.
  ".cm-lp-nested-host": { outline: "2px solid var(--fg-dim, #888)", outlineOffset: "1px", borderRadius: "4px" },
  ".cm-lp-nested-sel": { position: "relative", outline: "2px solid var(--accent, #4ea1ff)", outlineOffset: "2px", borderRadius: "4px" },
  // Nested pencil at the same corner offset as the others.
  ".cm-lp-nested-macro-edit": { position: "absolute", top: "-1.5em", left: "0", opacity: "1", zIndex: "5", transform: "translate(var(--aff-dx-nested, 0px), var(--aff-dy-nested, 0px))" },
  // Hover variant on nested slots, shown by the layout pass. pointer-events follow so an invisible button
  // takes no clicks.
  ".cm-lp-nested-macro-edit-hover": { opacity: "0", transition: "opacity 120ms", pointerEvents: "none" },
  ".cm-lp-nested-macro-edit-hover.cm-aff-shown": { opacity: "1", pointerEvents: "auto" },
  ".cm-lp-nested-edit-island": { outline: "2px solid var(--accent, #4ea1ff)", outlineOffset: "2px", borderRadius: "4px" },
  ".cm-lp-nested-edit-src": { width: "100%", minHeight: "4em", boxSizing: "border-box", fontFamily: "var(--font-mono, monospace)", fontSize: "0.85em" },
  ".cm-lp-excalidraw svg": { maxWidth: "100%", height: "auto", pointerEvents: "none" },
  // Empty-macro placeholder: a dashed block so the widget's presence is visible.
  ".cm-lp-macro-empty": {
    color: "var(--fg-dim, #888)",
    fontStyle: "italic",
    padding: "0.6em",
    border: "1px dashed var(--border, #888)",
    borderRadius: "4px",
    cursor: "pointer",
  },
  // Folded summary line. Click or za/zo expands it.
  ".cm-lp-macro-folded": {
    display: "inline-flex",
    alignItems: "center",
    gap: "3px",
    cursor: "pointer",
    color: "var(--fg-dim, #888)",
    fontStyle: "italic",
    fontSize: "0.95em",
  },
  // Stretch so an empty column is clickable.
  ".cm-lp-columns": { display: "flex", gap: "1.2em", alignItems: "stretch" },
  // An empty column keeps a full text line of hit area.
  ".cm-lp-column": { flex: "1 1 0", minWidth: "0", minHeight: "1.6em" },
  // Faint frame on hover for empty slots.
  ".cm-lp-column-empty:hover, .cm-lp-tabpanel-empty.cm-lp-tabpanel-active:hover": { outline: "1px dashed color-mix(in srgb, var(--accent, #4ea1ff) 50%, transparent)", outlineOffset: "-2px", borderRadius: "3px" },
  ".cm-lp-column > :first-child": { marginTop: "0" },
  // Tabs: a tab bar with only the active panel shown.
  ".cm-lp-tabbar": { display: "flex", gap: "0.25em", borderBottom: "1px solid var(--border, #888)", marginBottom: "0.6em" },
  // position:relative anchors the tab ×. Its padding applies only when an × exists (:has). Reading also
  // needs the override below.
  ".cm-lp-tab": { position: "relative", border: "none", background: "transparent", color: "var(--fg-dim, #888)", cursor: "pointer", padding: "0.3em 0.7em", fontSize: "0.9em", borderBottom: "2px solid transparent", marginBottom: "-1px" },
  ".cm-lp-tab:has(.cm-lp-tab-remove)": { paddingRight: "1.9em" },
  // Reading reuses the edit DOM, so hide the ×/＋.
  "&.cm-lp-mode-reading .cm-lp-tab": { paddingRight: "0.7em" },
  "&.cm-lp-mode-reading .cm-lp-tab-remove, &.cm-lp-mode-reading .cm-lp-layout-item-remove, &.cm-lp-mode-reading .cm-lp-layout-item-add": { display: "none" },
  ".cm-lp-tab:hover": { color: "var(--fg, inherit)" },
  ".cm-lp-tab-active": { color: "var(--fg, inherit)", borderBottomColor: "var(--accent, #4ea1ff)", fontWeight: "600" },
  ".cm-lp-tabpanel": { display: "none" },
  // An empty tab panel needs a hit area.
  ".cm-lp-tabpanel-active": { display: "block", minHeight: "1.6em" },
  ".cm-lp-tabpanel > :first-child": { marginTop: "0" },
  // A container with a nested child being edited shows raw lines with a left rail.
  ".cm-lp-columns-frame, .cm-lp-tabs-frame": { borderLeft: "2px solid var(--border, #888)", paddingLeft: "0.6em" },
  ".cm-lp-column-frame, .cm-lp-tab-frame": { borderLeft: "2px solid color-mix(in srgb, var(--accent, #4ea1ff) 40%, transparent)", paddingLeft: "0.6em" },
  // Details box. overflow stays visible so the edit button is not clipped. Children clip the corners.
  ".cm-lp-details-collapsible": { position: "relative", border: "1px solid var(--border, rgba(127,127,127,0.4))", borderRadius: "6px", margin: "0.3em 0" },
  // Corner clip: all corners while closed, top corners only when open.
  ".cm-lp-details-summary": { display: "flex", alignItems: "center", gap: "0.35em", padding: "0.4em 0.7em", cursor: "pointer", color: "var(--fg-dim, #888)", userSelect: "none", fontWeight: "600", borderRadius: "5px" },
  ".cm-lp-details-open .cm-lp-details-summary": { borderRadius: "5px 5px 0 0" },
  ".cm-lp-details-summary:hover": { background: "var(--panel-2, rgba(127,127,127,0.06))" },
  // Transitions only after mount (`details-animated`).
  ".cm-lp-details-arrow": { display: "inline-block", flex: "none", transformOrigin: "center", lineHeight: "1" },
  ".cm-lp-details-animated .cm-lp-details-arrow": { transition: "transform 160ms ease" },
  ".cm-lp-details-open .cm-lp-details-arrow": { transform: "rotate(90deg)" },
  // Grid row animates 0fr↔1fr. The inner body clips.
  ".cm-lp-details-bodywrap": { display: "grid", gridTemplateRows: "0fr" },
  ".cm-lp-details-animated .cm-lp-details-bodywrap": { transition: "grid-template-rows 180ms ease" },
  ".cm-lp-details-open .cm-lp-details-bodywrap": { gridTemplateRows: "1fr" },
  // Rounds the bottom corners (the box itself does not clip).
  ".cm-lp-details-body": { overflow: "hidden", minHeight: "0", borderRadius: "0 0 5px 5px" }, // no padding (see above)
  ".cm-lp-details-body-inner": { padding: "0.1em 0.7em 0.55em" },
  ".cm-lp-details-body-inner > :first-child": { marginTop: "0" },
  "@media (prefers-reduced-motion: reduce)": {
    ".cm-lp-details-animated .cm-lp-details-bodywrap, .cm-lp-details-animated .cm-lp-details-arrow": { transition: "none" },
  },
  ".cm-lp-details": { borderLeft: "3px solid var(--border, #888)", paddingLeft: "0.8em" },
  // ::: callout: tinted box with a semantic left bar, per line.
  ".cm-lp-callout": {
    // Neutral note hue by default. The bar is drawn without a border, which would curve with the rounded
    // first/last lines. Types override `--cb-bar`.
    "--cb-bar": "var(--callout-note, #6e7781)",
    // A background layer (a child strip's radius is clamped to half its width). Per-type rules set
    // `backgroundColor`, never `background`, which would reset the bar.
    backgroundColor: "color-mix(in srgb, var(--callout-note, #6e7781) 8%, transparent)",
    backgroundImage: "linear-gradient(to right, var(--cb-bar, var(--callout-note, #6e7781)) 0 var(--wks-bar-w, 3px), rgba(0,0,0,0) var(--wks-bar-w, 3px))",
    backgroundRepeat: "no-repeat",
    // Gutter for the absolutely positioned icon.
    position: "relative",
    // Plus the bar width, at every strip site.
    paddingLeft: "calc(2.8em + var(--wks-bar-w, 3px))",
  },
  // Per-type --callout-* tokens (tokens.css), never --accent.
  ".cm-lp-callout-note": { "--cb-bar": "var(--callout-note, #6e7781)", backgroundColor: "color-mix(in srgb, var(--callout-note, #6e7781) 8%, transparent)" },
  ".cm-lp-callout-info": { "--cb-bar": "var(--callout-info, #0969da)", backgroundColor: "color-mix(in srgb, var(--callout-info, #0969da) 10%, transparent)" },
  ".cm-lp-callout-tip": { "--cb-bar": "var(--callout-tip, #2ea043)", backgroundColor: "color-mix(in srgb, var(--callout-tip, #2ea043) 10%, transparent)" },
  ".cm-lp-callout-warning": { "--cb-bar": "var(--callout-warning, #d29922)", backgroundColor: "color-mix(in srgb, var(--callout-warning, #d29922) 13%, transparent)" },
  ".cm-lp-callout-danger": { "--cb-bar": "var(--callout-danger, #cf222e)", backgroundColor: "color-mix(in srgb, var(--callout-danger, #cf222e) 10%, transparent)" },
  // Header icon and label are in callout-icons.css.
  ".cm-lp-directive-label::before, .cm-lp-directive-label::after": { paddingTop: "0.1em" },
  // Hover drag handle left of the block: 24×24 hit area, 13px icon.
  ".cm-lp-block-grip": {
    position: "absolute",
    zIndex: "6",
    cursor: "grab",
    opacity: "0.7",
    color: "var(--fg-dim, #888)",
    userSelect: "none",
    lineHeight: "1.2",
    minWidth: "24px",
    minHeight: "24px",
    display: "none", // shown as `flex` by block-drag.ts
    alignItems: "center",
    justifyContent: "center",
    borderRadius: "4px",
    transition: "opacity 120ms ease, background 120ms ease, color 120ms ease",
  },
  ".cm-lp-block-grip:hover": { opacity: "1", color: "var(--fg, #444)", background: "var(--hover, rgba(128,128,128,0.18))" },
  ".cm-lp-block-droptarget": { boxShadow: "inset 0 2px 0 0 var(--accent, #4ea1ff)" },
  // Drop at doc end.
  ".cm-lp-block-droptarget-end": { boxShadow: "inset 0 -2px 0 0 var(--accent, #4ea1ff)" },
  // Table edit mode, without margin.
  ".cm-lp-table-edit": { position: "relative", border: "1px solid var(--accent, #4ea1ff)", borderRadius: "4px" },
  // So resize handles past the last cells cause no scrollbar.
  ".cm-lp-table-edit > .cm-lp-table-scroll": { padding: "4px" },
  // Floating toolbar above the selected cell.
  ".cm-lp-table-edit-bar": {
    position: "absolute",
    zIndex: "5",
    display: "flex",
    // Ops wrap by group so all stay visible without horizontal scroll.
    flexWrap: "wrap",
    maxWidth: "min(calc(100% - 6px), calc(100vw - 1.5rem))",
    alignItems: "center", // swatches line up with the icon buttons
    rowGap: "3px",
    gap: "4px",
    padding: "3px 4px",
    background: "var(--panel, #fff)",
    border: "1px solid var(--border, #888)",
    borderRadius: "6px",
    boxShadow: "0 2px 8px rgba(0,0,0,0.18)",
  },
  ".cm-lp-table-edit-btn": {
    display: "inline-flex",
    alignItems: "center",
    flexShrink: "0", // never compress the ops
    border: "1px solid transparent",
    borderRadius: "4px",
    background: "transparent",
    color: "var(--fg, inherit)",
    cursor: "pointer",
    fontSize: "0.8em",
    padding: "2px 6px",
  },
  ".cm-lp-table-edit-btn:hover": { background: "var(--panel-2, rgba(127,127,127,0.15))" },
  // Delete ops use the --danger token so destructive actions stand out.
  ".cm-lp-table-edit-btn-danger": { color: "var(--danger, #cf222e)" },
  ".cm-lp-table-edit-btn-danger:hover": { background: "color-mix(in srgb, var(--danger, #cf222e) 14%, transparent)" },
  ".cm-lp-table-edit th, .cm-lp-table-edit td": { cursor: "pointer", position: "relative" },
  ".cm-lp-col-resize": {
    position: "absolute",
    top: "0",
    right: "-3px",
    width: "7px",
    height: "100%",
    cursor: "col-resize",
    zIndex: "3",
  },
  ".cm-lp-row-resize": {
    position: "absolute",
    left: "0",
    bottom: "-3px",
    width: "100%",
    height: "7px",
    cursor: "row-resize",
    zIndex: "3",
  },
  // Select-handle band. Prefixed to beat the edit table's `.cm-lp-table` th/td rules.
  ".cm-lp-table-grid th.cm-lp-table-handle": {
    background: "var(--panel-2, rgba(127,127,127,0.28))", // header-band tint, distinct from cells
    border: "1px solid var(--border, #888)",
    padding: "1px 2px",
    textAlign: "center",
    verticalAlign: "middle",
    fontSize: "10px",
    fontWeight: "600",
    lineHeight: "1.2",
    color: "var(--fg-dim, #777)",
    cursor: "pointer",
    userSelect: "none",
  },
  ".cm-lp-table-grid th.cm-lp-table-handle:hover": { background: "var(--panel-3, #d8dce0)", color: "var(--fg)" }, // neutral hover
  ".cm-lp-table-grid .cm-lp-table-colhandle": { minWidth: "16px", height: "16px" },
  ".cm-lp-table-grid .cm-lp-table-rowhandle": { width: "22px" },
  ".cm-lp-table-grid .cm-lp-table-corner": { width: "22px", height: "16px", borderTopLeftRadius: "5px" },
  // Trailing "+" to append a column or row.
  ".cm-lp-table-grid .cm-lp-table-addcol, .cm-lp-table-grid .cm-lp-table-addrow": {
    color: "var(--fg-dim, #777)", // neutral "+"
    fontSize: "13px",
    fontWeight: "700",
    border: "1px dashed var(--border, #888)",
  },
  ".cm-lp-table-grid .cm-lp-table-addcol": { minWidth: "16px", height: "16px" },
  ".cm-lp-table-grid .cm-lp-table-addrow": { height: "16px" },
  // Structural op group in the toolbar.
  ".cm-lp-table-ops": { display: "inline-flex", flexShrink: "0", gap: "2px", alignItems: "center", borderLeft: "1px solid var(--border, #888)", paddingLeft: "4px", marginLeft: "2px" },
  // Selection: translucent fill, accent border on the outer edges only.
  ".cm-lp-table-grid .cm-lp-cell-sel": { background: "color-mix(in srgb, var(--accent, #4ea1ff) 14%, transparent)" }, // subtler selection fill
  ".cm-lp-table-grid .cm-lp-sel-t": { borderTop: "2px solid var(--accent, #4ea1ff)" },
  ".cm-lp-table-grid .cm-lp-sel-b": { borderBottom: "2px solid var(--accent, #4ea1ff)" },
  ".cm-lp-table-grid .cm-lp-sel-l": { borderLeft: "2px solid var(--accent, #4ea1ff)" },
  ".cm-lp-table-grid .cm-lp-sel-r": { borderRight: "2px solid var(--accent, #4ea1ff)" },
  ".cm-lp-table-swatch": {
    flex: "0 0 auto",
    width: "18px",
    height: "18px",
    border: "1px solid var(--border, #888)",
    borderRadius: "4px",
    cursor: "pointer",
    fontSize: "10px",
    lineHeight: "1",
    padding: "0",
    color: "var(--fg-dim, #888)",
  },
});

// Base theme plus the reading-mode root class.
export const livePreviewTheme: Extension = [livePreviewBaseTheme, readingModeClass];
