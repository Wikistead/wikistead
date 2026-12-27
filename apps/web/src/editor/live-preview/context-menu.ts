import { EditorView, showTooltip, type Tooltip, type TooltipView } from "@codemirror/view";
import { StateField, StateEffect, EditorSelection, Facet, Prec, type EditorState, type Extension } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { linkAt as sharedLinkAt } from "./link-at";
import { displayMode, linkPrompt } from "./decorations";
import i18n from "../../i18n";
import { INLINE_FORMATS, insertLink } from "./commands";
import { linkifyPaste, linkCopyRange } from "./paste-linkify";
import { diagramFenceAt, setDiagramAlign, imageAlignAt, setImageAlign, tableDirectiveAt, setTableAlign, innermostMacroAt, resolveNestedAnchor } from "./decorations";
import { tableBlockAt } from "../macros/fence";
import { toggleFenceSettings } from "./fence-settings-panel";
import { nestedSelectionField } from "./macro-edit";
import type { FenceAlign } from "@wikistead/macro-render";
import { uploadFiles } from "./image-drop";
import type { ImageUploader } from "./commands";

// Right-click menu for editable surfaces. Read-only views keep the native one. Lives in CM's tooltip
// layer (CM removes nodes added to view.dom).

type MenuKind = "selection" | "link" | "plain";
interface LinkRange { from: number; to: number; urlFrom: number; urlTo: number }
// Where to append a block-reference marker, plus any id already there.
interface BlockRef { lineTo: number; existingId: string | null }
interface MenuState { pos: number; kind: MenuKind; link?: LinkRange; diagramFrom?: number; imageFrom?: number; tableFrom?: number; blockRef?: BlockRef; codeFenceFrom?: number; macroBlock?: { from: number; to: number } } // codeFenceFrom = a plain code fence at the click. tableFrom = a table block at the click

// The current page's id (member surfaces only). Without it the block-reference entry is hidden.
const selfPageIdFacet = Facet.define<string | undefined, string | undefined>({ combine: (v) => v[0] });
const imageUploaderFacet = Facet.define<ImageUploader | undefined, ImageUploader | undefined>({ combine: (v) => v[0] });

const openMenu = StateEffect.define<MenuState>();
const closeMenu = StateEffect.define<null>();

const menuField = StateField.define<MenuState | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(openMenu)) return e.value;
      if (e.is(closeMenu)) return null;
    }
    // A doc edit closes the menu. A selection change must not: the right-click's mouseup would close it.
    if (value && tr.docChanged) return null;
    return value;
  },
  provide: (f) =>
    showTooltip.computeN([f], (state) => {
      const v = state.field(f);
      return v ? [menuTooltip(v)] : [];
    }),
});

// Same link hit test as the link dialog, unlink and paste (link-at.ts).
function linkAt(state: EditorState, pos: number): LinkRange | null {
  const hit = sharedLinkAt(state, pos);
  return hit ? { from: hit.from, to: hit.to, urlFrom: hit.urlFrom, urlTo: hit.urlTo } : null;
}

function fromAnotherEditor(t: EventTarget | null, view: EditorView): boolean {
  const ed = (t as HTMLElement | null)?.closest?.(".cm-editor");
  return !!ed && ed !== view.dom;
}

function close(view: EditorView): void {
  view.dispatch({ effects: closeMenu.of(null) });
  view.focus();
}

// ── Item actions ─────────────────────────────────────────────────────────────
function selectedText(view: EditorView): string {
  const { from, to } = view.state.selection.main;
  return view.state.doc.sliceString(from, to);
}
// Menu copy/paste bypasses clipboard events, so it reuses the native paste helpers (safeHref stays the
// only URL check). Copied links also get text/html.
async function writeClipboard(plain: string, html?: string): Promise<void> {
  try {
    if (html && typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({
        "text/plain": new Blob([plain], { type: "text/plain" }),
        "text/html": new Blob([html], { type: "text/html" }),
      })]);
      return;
    }
    await navigator.clipboard?.writeText(plain);
  } catch { /* clipboard unavailable or denied */ }
}
function doCopy(view: EditorView): void {
  const { from, to } = view.state.selection.main;
  if (from !== to) {
    const copy = linkCopyRange(view.state, from, to); // widen to whole links so the source is complete
    void writeClipboard(copy?.plain ?? view.state.doc.sliceString(from, to), copy?.html);
  }
  close(view);
}
function doCut(view: EditorView): void {
  const { from, to } = view.state.selection.main;
  if (from !== to) {
    const copy = linkCopyRange(view.state, from, to);
    void writeClipboard(copy?.plain ?? view.state.doc.sliceString(from, to), copy?.html);
    // Remove the (possibly widened) range that was copied.
    const cutFrom = copy?.from ?? from, cutTo = copy?.to ?? to;
    view.dispatch({ changes: { from: cutFrom, to: cutTo, insert: "" }, selection: EditorSelection.cursor(cutFrom) });
  }
  view.dispatch({ effects: closeMenu.of(null) });
  view.focus();
}
export async function pasteFromClipboard(view: EditorView): Promise<void> {
  // Read text/html too so a rich link becomes `[text](href)`, falling back to readText.
  let text = "", html = "";
  try {
    const items = await navigator.clipboard.read();
    const images: File[] = [];
    for (const it of items) {
      // Types are alternate representations: take one, or the image uploads once per type.
      const imageType = it.types.find((type) => type.startsWith("image/"));
      if (imageType) {
        const blob = await it.getType(imageType);
        const extension = imageType.slice("image/".length).replace(/[^a-z0-9.+-]/gi, "") || "image";
        images.push(new File([blob], `pasted-image-${images.length + 1}.${extension}`, { type: imageType }));
      }
      if (it.types.includes("text/plain")) text = await (await it.getType("text/plain")).text();
      if (it.types.includes("text/html")) html = await (await it.getType("text/html")).text();
    }
    const upload = view.state.facet(imageUploaderFacet);
    // No uploader (nested editors): fall through to text, so it is not dropped.
    if (images.length > 0 && upload) {
      await uploadFiles(view, upload, images);
      view.focus();
      return;
    }
  } catch {
    try { text = await navigator.clipboard.readText(); } catch { /* clipboard denied */ }
  }
  const sel = view.state.selection.main;
  const md = linkifyPaste({ text, html, selectedText: view.state.sliceDoc(sel.from, sel.to) });
  const insert = md ?? text;
  if (insert) view.dispatch(view.state.replaceSelection(insert), { scrollIntoView: true });
  view.focus();
}
function doPaste(view: EditorView): void {
  close(view);
  void pasteFromClipboard(view);
}
// Plain text strip of emphasis markers. It does no AST unwrap.
function doClearFormat(view: EditorView): void {
  const { from, to } = view.state.selection.main;
  const text = view.state.doc.sliceString(from, to);
  const cleaned = text.replace(/\*\*|__|~~|[*_`]/g, "");
  view.dispatch({ changes: { from, to, insert: cleaned }, selection: EditorSelection.range(from, from + cleaned.length) });
  view.focus();
}
// Select the URL for retyping; in WYSIWYG it is hidden, so open the link dialog.
function doEditLink(view: EditorView, link: LinkRange): void {
  view.dispatch({ effects: closeMenu.of(null) });
  if (view.state.facet(displayMode) === "wysiwyg" && view.state.facet(linkPrompt)) {
    view.dispatch({ selection: EditorSelection.cursor(link.from), scrollIntoView: true });
    insertLink(view);
    return;
  }
  view.dispatch({ selection: EditorSelection.range(link.urlFrom, link.urlTo), scrollIntoView: true });
  view.focus();
}
// "Insert…" types a `/`, which opens the slash palette.
function doInsert(view: EditorView): void {
  view.dispatch({ effects: closeMenu.of(null) });
  view.dispatch(view.state.replaceSelection("/"));
  view.focus();
}

// "Copy block reference": a trailing ` ^<id>` on the line, for text blocks only (fences, tables and
// macros cannot hold one). The clipboard gets `pageId#^id`, which `:::embed-page` accepts.
const BLOCK_REF_LINE_RE = /[ \t]\^([a-z0-9-]{3,24})$/;
const ATOM_ANCESTORS = new Set(["FencedCode", "CodeBlock", "CodeText", "Table", "HTMLBlock"]); // no in-atom markers

// The block-ref target at `pos`, or null without a page id, on a blank line, or inside an atom block.
function blockRefTarget(state: EditorState, pos: number, selfPageId: string | undefined): BlockRef | null {
  if (!selfPageId) return null;
  const line = state.doc.lineAt(pos);
  if (line.text.trim() === "") return null;
  for (let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(state).resolveInner(pos, 0); n; n = n.parent)
    if (ATOM_ANCESTORS.has(n.name)) return null;
  const m = BLOCK_REF_LINE_RE.exec(line.text);
  return { lineTo: line.to, existingId: m ? m[1]! : null };
}

// Ids must be unique: lookup takes the first match.
function genBlockId(doc: string): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  for (let attempt = 0; attempt < 20; attempt++) {
    let id = "";
    for (let i = 0; i < 6; i++) id += alphabet[Math.floor(Math.random() * alphabet.length)];
    if (!new RegExp(`[ \\t]\\^${id}(?![\\w-])`).test(doc)) return id;
  }
  return `b${Date.now().toString(36)}`.slice(0, 24);
}

// Append at the line end (no earlier offset moves) or reuse the marker, then copy `pageId#^id`.
function doCopyBlockRef(view: EditorView, target: BlockRef, selfPageId: string): void {
  let id = target.existingId;
  if (!id) {
    id = genBlockId(view.state.doc.toString());
    view.dispatch({ changes: { from: target.lineTo, insert: ` ^${id}` } });
  }
  const ref = `${selfPageId}#^${id}`;
  void navigator.clipboard?.writeText(ref).catch(() => { /* clipboard unavailable or denied */ });
  close(view);
}

// Full Markdown source, fence or `:::` markers included.
function doCopyBlock(view: EditorView, b: { from: number; to: number }): void {
  const doc = view.state.doc;
  const text = view.state.sliceDoc(doc.lineAt(b.from).from, doc.lineAt(Math.min(b.to, doc.length)).to);
  void navigator.clipboard?.writeText(text).catch(() => { /* clipboard unavailable or denied */ });
  close(view);
}

function menuTooltip(v: MenuState): Tooltip {
  return {
    pos: v.pos,
    above: false,
    strictSide: false,
    arrow: false,
    create: (view): TooltipView => {
      const dom = document.createElement("div");
      dom.className = "lp-context-menu";
      dom.setAttribute("data-testid", "context-menu");
      dom.setAttribute("role", "menu");
      const item = (id: string, label: string, run: () => void) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "lp-context-item";
        b.setAttribute("role", "menuitem");
        b.textContent = label;
        b.setAttribute("data-testid", `ctx-item-${id}`);
        b.addEventListener("mousedown", (e) => { e.preventDefault(); run(); });
        dom.appendChild(b);
      };
      const sep = () => {
        const s = document.createElement("div");
        s.className = "lp-context-sep";
        s.setAttribute("role", "separator");
        dom.appendChild(s);
      };

      if (v.kind === "selection") {
        for (const f of INLINE_FORMATS) item(f.id, i18n.t(f.labelKey), () => { f.run(view); close(view); });
        sep();
        item("copy", i18n.t("contextMenu.copy"), () => doCopy(view));
        item("cut", i18n.t("contextMenu.cut"), () => doCut(view));
        item("paste", i18n.t("contextMenu.paste"), () => doPaste(view));
        if (v.link) { sep(); item("editlink", i18n.t("contextMenu.editLink"), () => doEditLink(view, v.link!)); }
        sep();
        item("clearformat", i18n.t("contextMenu.clearFormat"), () => doClearFormat(view));
      } else if (v.kind === "link" && v.link) {
        item("editlink", i18n.t("contextMenu.editLink"), () => doEditLink(view, v.link!));
        item("paste", i18n.t("contextMenu.paste"), () => doPaste(view));
      } else {
        item("paste", i18n.t("contextMenu.paste"), () => doPaste(view));
        item("insert", i18n.t("contextMenu.insert"), () => doInsert(view));
        if (v.blockRef) {
          const selfPageId = view.state.facet(selfPageIdFacet);
          if (selfPageId) { sep(); item("copyblockref", i18n.t("contextMenu.copyBlockRef"), () => doCopyBlockRef(view, v.blockRef!, selfPageId)); }
        }
      }

      // The fence header's copy button copies only the content; this copies the whole innermost macro.
      if (v.macroBlock) {
        sep();
        item("copyblock", i18n.t("contextMenu.copyBlock"), () => doCopyBlock(view, v.macroBlock!));
      }

      if (v.codeFenceFrom != null && v.diagramFrom == null) {
        sep();
        item("codesettings", i18n.t("contextMenu.codeSettings"), () => { toggleFenceSettings(view, v.codeFenceFrom!); close(view); });
      }

      // Diagram alignment. Uses the fence's opening position: the click position can be on the end boundary.
      if (v.diagramFrom != null) {
        sep();
        for (const a of ["left", "center", "right"] as FenceAlign[]) {
          item(`align-${a}`, i18n.t(`contextMenu.align${a[0]!.toUpperCase()}${a.slice(1)}`), () => { setDiagramAlign(view, v.diagramFrom!, a); close(view); });
        }
      }
      // Choosing center or right on a pipe table converts it to `:::table{align=…}`, the only form that
      // carries the attribute.
      if (v.tableFrom != null) {
        sep();
        for (const a of ["left", "center", "right"] as FenceAlign[]) {
          item(`align-${a}`, i18n.t(`contextMenu.align${a[0]!.toUpperCase()}${a.slice(1)}`), () => { setTableAlign(view, v.tableFrom!, a); close(view); });
        }
      }
      // Standalone image alignment (?align=).
      if (v.imageFrom != null) {
        sep();
        for (const a of ["left", "center", "right"] as FenceAlign[]) {
          item(`align-${a}`, i18n.t(`contextMenu.align${a[0]!.toUpperCase()}${a.slice(1)}`), () => { setImageAlign(view, v.imageFrom!, a); close(view); });
        }
      }

      // Registered a tick later so the opening right-click does not close it.
      const onDocMouseDown = (ev: MouseEvent) => {
        if (!dom.contains(ev.target as Node)) view.dispatch({ effects: closeMenu.of(null) });
      };
      const t = window.setTimeout(() => document.addEventListener("mousedown", onDocMouseDown), 0);
      return { dom, destroy() { window.clearTimeout(t); document.removeEventListener("mousedown", onDocMouseDown); } };
    },
  };
}

// Highest precedence so the native menu is suppressed first.
const menuEvents = Prec.highest(
  EditorView.domEventHandlers({
    // The browser would collapse the selection on right mousedown.
    mousedown(e, view) {
      if (fromAnotherEditor(e.target, view)) return false; // the nested editor's own menu handles it
      if (e.button === 2 && !view.state.readOnly) { e.preventDefault(); return true; }
      return false;
    },
    contextmenu(e, view) {
      if (view.state.readOnly) return false; // native browser menu
      // Nested editors' events bubble through here.
      if (fromAnotherEditor(e.target, view)) return false;
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos == null) return false;
      const sel = view.state.selection.main;
      let kind: MenuKind;
      let link: LinkRange | undefined;
      if (!sel.empty) {
        kind = "selection";
        link = linkAt(view.state, sel.from) ?? linkAt(view.state, pos) ?? undefined;
      } else {
        const l = linkAt(view.state, pos);
        if (l) { kind = "link"; link = l; } else { kind = "plain"; }
      }
      // On a tall widget posAtCoords can land on the end boundary, which resolves to the parent, so prefer
      // the widget's own position (posAtDOM). Pipe tables use a different wrapper class.
      const wrapEl = (e.target as HTMLElement | null)?.closest?.(".cm-lp-macro-wrap, .cm-lp-table-wrap, .cm-lp-table-edit") as HTMLElement | null;
      let wrapPos: number | null = null;
      if (wrapEl) { try { wrapPos = view.posAtDOM(wrapEl); } catch { wrapPos = null; } }
      const diagramFrom = diagramFenceAt(view.state, pos) ?? (wrapPos != null ? diagramFenceAt(view.state, wrapPos) : null) ?? undefined;
      const imageFrom = imageAlignAt(view.state, pos) ?? (wrapPos != null ? imageAlignAt(view.state, wrapPos) : null) ?? undefined;
      // A `:::table` first, then a GFM pipe table.
      const tableFrom = tableDirectiveAt(view.state, pos)
        ?? (wrapPos != null ? tableDirectiveAt(view.state, wrapPos) : null)
        ?? tableBlockAt(view.state, pos)?.from
        ?? (wrapPos != null ? tableBlockAt(view.state, wrapPos)?.from : null)
        ?? undefined;
      // A plain code fence offers its settings panel (diagram fences are excluded when the menu is built).
      const codeFenceFrom = codeFenceLineAt(view.state, pos) ?? undefined;
      const blockRef = kind === "plain" ? (blockRefTarget(view.state, pos, view.state.facet(selfPageIdFacet)) ?? undefined) : undefined;
      // Innermost macro at the click. The mousedown may have re-rendered the container and dropped the
      // data-mac-pos tag, so the active nested selection is the fallback.
      const nestedSel = view.state.field(nestedSelectionField, false);
      const nestedAnchor = resolveNestedAnchor(e.target)
        ?? (nestedSel && pos >= nestedSel.container.from && pos <= nestedSel.container.to ? nestedSel.anchor : null);
      const macroBlock = innermostMacroAt(view.state, nestedAnchor ?? pos)
        ?? (wrapPos != null ? innermostMacroAt(view.state, wrapPos) : null)
        ?? undefined;
      view.dispatch({ effects: openMenu.of({ pos, kind, link, diagramFrom, imageFrom, tableFrom, blockRef, codeFenceFrom, macroBlock }) });
      e.preventDefault();
      return true;
    },
    keydown(e, view) {
      if (e.key === "Escape" && view.state.field(menuField, false)) {
        view.dispatch({ effects: closeMenu.of(null) });
        e.preventDefault();
        return true;
      }
      return false;
    },
  }),
);

// Start of the opening line of the code fence containing `pos`, or null. From the syntax tree, so
// opening and closing fences are not confused.
export function codeFenceOpeningAt(state: import("@codemirror/state").EditorState, pos: number): number | null {
  return codeFenceLineAt(state, pos);
}

function codeFenceLineAt(state: import("@codemirror/state").EditorState, pos: number): number | null {
  const doc = state.doc;
  const clamped = Math.min(Math.max(pos, 0), doc.length);
  // Both sides: one side misses a position at the block's far edge.
  for (const side of [1, -1] as const) {
    let node: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(state).resolveInner(clamped, side);
    while (node && node.name !== "FencedCode") node = node.parent;
    if (node) return doc.lineAt(node.from).from;
  }
  // Fences inside a directive are not FencedCode nodes, so pair them with a forward scan from the top.
  const posLine = doc.lineAt(clamped).number;
  let open: { lineFrom: number; lineNo: number; marker: string; len: number } | null = null;
  for (let n = 1; n <= doc.lines; n++) {
    if (!open && n > posLine) return null; // past pos with no fence open → pos isn't inside one
    const line = doc.line(n);
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line.text);
    if (!m) continue;
    if (!open) {
      open = { lineFrom: line.from, lineNo: n, marker: m[1]![0]!, len: m[1]!.length };
    } else if (m[1]![0] === open.marker && m[1]!.length >= open.len && m[2]!.trim() === "") {
      // closing fence: same marker, at least as long, no info string
      if (posLine >= open.lineNo && posLine <= n) return open.lineFrom;
      open = null;
    }
  }
  return open && posLine >= open.lineNo ? open.lineFrom : null; // unterminated fence runs to the doc end
}

export function contextMenu(opts: { selfPageId?: string; uploadImage?: ImageUploader } = {}): Extension {
  return [menuField, menuEvents, selfPageIdFacet.of(opts.selfPageId), imageUploaderFacet.of(opts.uploadImage)];
}
