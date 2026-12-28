import { mergeRect, unmergeAt, toHtml, styleToCss, insertColAt, insertRowAt, deleteColAt, deleteRowAt, parseTableSource, tableAlignOf, tableFence, type Grid, type CellStyle } from "../macros/table-model";
import type { InnerEditHost, InlineEditor, InlineController } from "../macros/registry";
import { asMacroSource } from "../macros/registry";
import { renderCellInline, renderCellFragment, cellElToText, copyCellSelection, insertBrAtCaret, insertTextAtCaret, dropZeroWidthBeforeCaret, stripZeroWidth } from "../macros/table-cell-dom";
import { markCellFit, setFixedFit, sizedColumns, tableScrollBox } from "../macros/table-fit";
import { pipeCellToText } from "@wikistead/macro-render";
import { mountCellFormatToolbar } from "./cell-inline-format";
import { linkifyPaste, MARKDOWN_TYPE } from "./paste-linkify";

// Insert an inline fragment at the cell caret, built with createElement and never innerHTML.
function insertInlineDomAtCaret(frag: DocumentFragment): void {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return;
  const range = sel.getRangeAt(0);
  range.deleteContents();
  range.insertNode(frag);
  range.collapse(false); // caret after the inserted content
  sel.removeAllRanges();
  sel.addRange(range);
}

function caretInLink(): boolean {
  const node = window.getSelection()?.anchorNode;
  return !!(node instanceof Element ? node : node?.parentElement)?.closest("a");
}

// Size per resized column/row so the block's far edge lands on the pointer, clamped to `min` and
// maxBlock / n.
export function uniformResizeSize(pointer: number, blockStart: number, n: number, min: number, maxBlock: number): number {
  let per = Math.round((pointer - blockStart) / n);
  per = Math.max(min, per);
  if (per * n > maxBlock) per = Math.floor(maxBlock / n);
  return per;
}

// Fixed background palette of plain hex values that pass the style allowlist. Undefined clears.
const BG_PRESETS: { id: string; value: string | undefined; title: string }[] = [
  { id: "clear", value: undefined, title: "No fill" },
  { id: "accent", value: "var(--accent)", title: "Accent" },
  { id: "red", value: "#fde8e8", title: "Red" },
  { id: "yellow", value: "#fef3c7", title: "Yellow" },
  { id: "green", value: "#e7f6e7", title: "Green" },
  { id: "blue", value: "#e6f0fb", title: "Blue" },
];

// The tints are light, so set a dark text colour or dark mode's light text would vanish.
export function contrastColor(bg: string | undefined): string | undefined {
  if (!bg) return undefined;
  if (bg.startsWith("var(")) return "var(--accent-fg)"; // the palette's only var() is --accent
  const m = /^#([0-9a-f]{6})$/i.exec(bg.trim());
  if (!m) return undefined;
  const n = parseInt(m[1]!, 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; // sRGB relative luminance (simple)
  return lum > 0.6 ? "#1f2328" : "#ffffff";
}

function btn(label: string, testid: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "cm-lp-table-edit-btn";
  b.textContent = label;
  b.setAttribute("data-testid", testid);
  return b;
}

// Static SVG with no user data, so innerHTML is safe.
const I = (paths: string) => `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">${paths}</svg>`;
const ICON: Record<string, string> = {
  merge: I('<rect x="2" y="3.5" width="12" height="9" rx="1"/><path d="M8 3.5v9" stroke-dasharray="1.5 1.5"/><path d="M5.5 8h5M9 6l1.5 2L9 10M6.5 6L5 8l1.5 2"/>'),
  unmerge: I('<rect x="2" y="3.5" width="12" height="9" rx="1"/><path d="M8 3.5v9"/>'),
  alignLeft: I('<path d="M2 4h12M2 8h7M2 12h10"/>'),
  alignCenter: I('<path d="M2 4h12M5 8h6M3 12h10"/>'),
  alignRight: I('<path d="M2 4h12M7 8h7M4 12h10"/>'),
  // SVG, because Unicode glyphs render as tofu or with mismatched weight on some platforms.
  colInsBefore: I('<rect x="9" y="2.5" width="4.5" height="11" rx="1"/><path d="M3.5 8h3.5M5.25 6.25v3.5"/>'),
  colInsAfter: I('<rect x="2.5" y="2.5" width="4.5" height="11" rx="1"/><path d="M9 8h3.5M10.75 6.25v3.5"/>'),
  rowInsAbove: I('<rect x="2.5" y="9" width="11" height="4.5" rx="1"/><path d="M6.25 5.25h3.5M8 3.5v3.5"/>'),
  rowInsBelow: I('<rect x="2.5" y="2.5" width="11" height="4.5" rx="1"/><path d="M6.25 10.75h3.5M8 9v3.5"/>'),
  del: I('<path d="M3 4.5h10M6.5 4.5V3.2a.7.7 0 0 1 .7-.7h1.6a.7.7 0 0 1 .7.7v1.3M4.6 4.5l.6 8a1 1 0 0 0 1 .9h3.6a1 1 0 0 0 1-.9l.6-8M6.6 7v3.5M9.4 7v3.5"/>'),
  noFill: I('<circle cx="8" cy="8" r="5.5"/><path d="M4.1 4.1l7.8 7.8"/>'),
};
function svgBtn(svg: string, testid: string, title: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "cm-lp-table-edit-btn";
  b.innerHTML = svg; // trusted static icon
  b.dataset.tip = title; // fast tooltip (not the native title)
  b.setAttribute("data-testid", testid);
  return b;
}

// Cell a keyboard session was on when a commit re-mounted the grid (replaceSource re-mounts
// synchronously and moves focus to the page).
let resumeKeyboardCell: [number, number] | null = null;

// Outside vim insert mode (`cm-vimMode`), the grid takes hjkl to move and i / a to edit.
function vimNormalAround(el: HTMLElement): boolean {
  return !!el.closest(".cm-vimMode");
}

export const tableInlineEditor: InlineEditor = {
  mount(container: HTMLElement, host: InnerEditHost): InlineController {
    const parsed: Grid = parseTableSource(host.getSource());
    // An empty :::table would render as a sliver, so show a 2x2 starter. Nothing is written until edited.
    const grid: Grid = parsed.length > 0 ? parsed : [
      [{ text: "", header: true, colspan: 1, rowspan: 1 }, { text: "", header: true, colspan: 1, rowspan: 1 }],
      [{ text: "", header: false, colspan: 1, rowspan: 1 }, { text: "", header: false, colspan: 1, rowspan: 1 }],
    ];
    container.className = "cm-lp-table-edit";
    container.setAttribute("data-testid", "table-edit");

    // Floating toolbar near the selected cells. Hidden while nothing is selected.
    const bar = document.createElement("div");
    bar.className = "cm-lp-table-edit-bar";
    bar.style.display = "none";
    const mergeBtn = svgBtn(ICON.merge!, "table-merge", "Merge cells");
    const unmergeBtn = svgBtn(ICON.unmerge!, "table-unmerge", "Unmerge cells");
    const alignL = svgBtn(ICON.alignLeft!, "table-align-left", "Align left");
    const alignC = svgBtn(ICON.alignCenter!, "table-align-center", "Align center");
    const alignR = svgBtn(ICON.alignRight!, "table-align-right", "Align right");
    const headerBtn = btn("H", "table-header");
    headerBtn.dataset.tip = "Toggle header cells";
    const doneBtn = btn("Done", "table-done");
    // Insert/delete the selected column or row.
    const colOps = document.createElement("span");
    colOps.className = "cm-lp-table-ops";
    const colInsL = svgBtn(ICON.colInsBefore!, "table-col-insert-before", "Insert column before");
    const colInsR = svgBtn(ICON.colInsAfter!, "table-col-insert-after", "Insert column after");
    const colDel = svgBtn(ICON.del!, "table-col-delete", "Delete column");
    colDel.classList.add("cm-lp-table-edit-btn-danger"); // destructive → --danger (red)
    colOps.append(colInsL, colInsR, colDel);
    const rowOps = document.createElement("span");
    rowOps.className = "cm-lp-table-ops";
    const rowInsT = svgBtn(ICON.rowInsAbove!, "table-row-insert-above", "Insert row above");
    const rowInsB = svgBtn(ICON.rowInsBelow!, "table-row-insert-below", "Insert row below");
    const rowDel = svgBtn(ICON.del!, "table-row-delete", "Delete row");
    rowDel.classList.add("cm-lp-table-edit-btn-danger"); // destructive → --danger (red)
    rowOps.append(rowInsT, rowInsB, rowDel);
    // The bar wraps when narrow. Each op group wraps as a whole.
    const mkGroup = (...els: HTMLElement[]) => { const g = document.createElement("span"); g.className = "cm-lp-table-ops"; g.append(...els); return g; };
    // Background presets.
    const colorGroup = document.createElement("span");
    colorGroup.className = "cm-lp-table-ops";
    for (const p of BG_PRESETS) {
      const sw = document.createElement("button");
      sw.type = "button";
      sw.className = "cm-lp-table-swatch";
      sw.dataset.tip = p.title;
      sw.setAttribute("data-testid", "table-bg-" + p.id);
      sw.style.background = p.value ?? "transparent";
      if (!p.value) sw.innerHTML = ICON.noFill!; // static SVG
      sw.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); patchStyle({ bg: p.value, color: contrastColor(p.value) }); });
      colorGroup.appendChild(sw);
    }
    bar.append(mkGroup(mergeBtn, unmergeBtn), mkGroup(alignL, alignC, alignR), mkGroup(headerBtn), colOps, rowOps, colorGroup, mkGroup(doneBtn));

    const selected = new Set<string>(); // "r,c" of selected origin cells
    const cellEls = new Map<string, HTMLElement>();
    const ncols = grid.reduce((m, row) => Math.max(m, row.length), 0);
    let dragging = false;
    let editing = false; // a cell is in contenteditable text-edit mode
    let anchor: [number, number] = [0, 0];
    // Target column/row of the structural ops; -1 when nothing is selected.
    let selMode: "cells" | "col" | "row" = "cells";
    let selCol = -1;
    let selRow = -1;
    // Outer right/bottom edge of the selection (span-aware), so "insert after" lands outside it.
    let selColEnd = -1;
    let selRowEnd = -1;

    const applySel = () => {
      // Fill selected cells, with an accent border only on the outer edges.
      for (const [k, el] of cellEls) {
        const sel = selected.has(k);
        el.classList.toggle("cm-lp-cell-sel", sel);
        const [r, c] = k.split(",").map(Number) as [number, number];
        el.classList.toggle("cm-lp-sel-t", sel && !selected.has(`${r - 1},${c}`));
        el.classList.toggle("cm-lp-sel-b", sel && !selected.has(`${r + 1},${c}`));
        el.classList.toggle("cm-lp-sel-l", sel && !selected.has(`${r},${c - 1}`));
        el.classList.toggle("cm-lp-sel-r", sel && !selected.has(`${r},${c + 1}`));
      }
      updateToolbar();
    };
    const setRect = (r1: number, c1: number, r2: number, c2: number) => {
      selected.clear();
      const lr = Math.min(r1, r2), hr = Math.max(r1, r2), lc = Math.min(c1, c2), hc = Math.max(c1, c2);
      for (let r = lr; r <= hr; r++) for (let c = lc; c <= hc; c++) if (grid[r]?.[c]) selected.add(`${r},${c}`);
      // Structural ops target the selection's top-left cell.
      const fullH = lr === 0 && hr === grid.length - 1;
      const fullW = lc === 0 && hc === ncols - 1;
      selMode = fullH && lc === hc ? "col" : fullW && lr === hr ? "row" : "cells";
      selCol = lc;
      selRow = lr;
      // Include merged cells that span past the rectangle.
      selColEnd = hc;
      selRowEnd = hr;
      for (const k of selected) {
        const [r, c] = k.split(",").map(Number) as [number, number];
        const cell = grid[r]?.[c];
        if (!cell) continue;
        selColEnd = Math.max(selColEnd, c + cell.colspan - 1);
        selRowEnd = Math.max(selRowEnd, r + cell.rowspan - 1);
      }
      applySel();
    };

    // Border drag: preview, then commit on release. All `n` affected columns/rows take one size, and the
    // preview touches exactly the cells the commit writes.
    const dragSize = (e: PointerEvent, axis: "x" | "y", previewEls: HTMLElement[], n: number, commit: (px: number) => void) => {
      const target = e.target as HTMLElement;
      target.setPointerCapture(e.pointerId);
      const startEdge = (el: HTMLElement) => (axis === "x" ? el.getBoundingClientRect().left : el.getBoundingClientRect().top);
      const endEdge = (el: HTMLElement) => (axis === "x" ? el.getBoundingClientRect().right : el.getBoundingClientRect().bottom);
      const blockStart = Math.min(...previewEls.map(startEdge)); // left/top of the leftmost/topmost affected col/row
      const blockSize0 = Math.max(...previewEls.map(endEdge)) - blockStart; // current total size of the affected block
      const min = axis === "x" ? 40 : 24;
      // The table never grows wider than the container.
      const tableEl = previewEls[0]?.closest("table");
      const maxBlock = axis === "x" && tableEl
        ? Math.max(n * min, container.clientWidth - 24 - (tableEl.getBoundingClientRect().width - blockSize0))
        : Infinity;
      const size = (ev: PointerEvent) => uniformResizeSize(axis === "x" ? ev.clientX : ev.clientY, blockStart, n, min, maxBlock);
      const move = (ev: PointerEvent) => {
        const s = size(ev) + "px";
        for (const el of previewEls) { if (axis === "x") { el.style.width = s; setFixedFit(el, s); } else el.style.height = s; }
      };
      const up = (ev: PointerEvent) => { target.removeEventListener("pointermove", move); target.removeEventListener("pointerup", up); commit(size(ev)); };
      target.addEventListener("pointermove", move);
      target.addEventListener("pointerup", up);
    };
    const resizeHandle = (cls: string, testid: string, start: (e: PointerEvent) => void) => {
      const h = document.createElement("span");
      h.className = cls;
      h.setAttribute("data-testid", testid);
      h.addEventListener("pointerdown", (e) => { e.preventDefault(); e.stopPropagation(); start(e); });
      return h;
    };

    const table = document.createElement("table");
    const sized = sizedColumns(grid); // columns that keep the author's width
    table.className = "cm-lp-table cm-lp-table-merged cm-lp-table-grid";
    // Focusable so a selected cell receives keystrokes.
    table.tabIndex = -1;

    // Dragging inside a multi-cell selection resizes all selected columns/rows.
    const dragCols = (c: number) => { const sset = new Set(coords().map(([, cc]) => cc)); return selected.has(`${anchor[0]},${c}`) && sset.size > 1 ? [...sset] : [c]; };
    const dragRows = (r: number) => { const sset = new Set(coords().map(([rr]) => rr)); return selected.has(`${r},${anchor[1]}`) && sset.size > 1 ? [...sset] : [r]; };
    // Origin cells, for the resize preview.
    const colCellsOf = (ci: number) => [...cellEls].filter(([k]) => Number(k.split(",")[1]) === ci).map(([, el]) => el);
    const rowCellsOf = (ri: number) => [...cellEls].filter(([k]) => Number(k.split(",")[0]) === ri).map(([, el]) => el);

    // In-place cell editing via contenteditable. host.beginTextEdit hands over focus. Enter and blur
    // commit, Shift+Enter inserts <br>, Esc discards. A commit rewrites the block and remounts.
    let editHandle: { end(): void } | null = null;
    // `overwrite` replaces the content with the typed text. Undefined edits the existing text.
    let keyboardSession = false;
    const beginEdit = (el: HTMLElement, r: number, c: number, overwrite?: string, caretAtStart = false) => {
      const cur = grid[r]?.[c];
      if (!cur || editing) return;
      editing = true;
      selected.clear();
      applySel();
      // Drop the resize handles.
      el.querySelectorAll(".cm-lp-col-resize, .cm-lp-row-resize").forEach((h) => h.remove());
      renderCellInline(el, overwrite ?? cur.text, true); // WYSIWYG inline marks
      const untouched = overwrite === undefined ? cellElToText(el) : null;
      el.contentEditable = "true";
      el.classList.add("cm-lp-cell-editing");
      if (el.dataset.fit !== "fixed") delete el.dataset.fit; // text being typed must wrap, even in a short one-line cell
      editHandle = host.beginTextEdit(el);
      // The editor's own toolbar cannot reach a selection inside the cell.
      const fmtBar = mountCellFormatToolbar(el);
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(caretAtStart); // caret at end (vim `i`: at the start)
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      const finish = (commit: boolean) => {
        if (!editing) return;
        editing = false;
        fmtBar.destroy();
        el.removeEventListener("blur", onBlur);
        el.removeEventListener("keydown", onKey);
        el.removeEventListener("paste", onPaste);
        el.removeEventListener("copy", onCopy);
        el.removeEventListener("cut", onCopy);
        el.removeEventListener("dragstart", onDragStart);
        editHandle?.end(); // hand focus back (view.focus() inline, no-op in the modal)
        editHandle = null;
        const read = cellElToText(el);
        // Leaving a cell as it was writes nothing: a commit also reformats the rest of the table.
        const changed = commit && read !== untouched && stripZeroWidth(read) !== cur.text;
        if (!changed) {
          // Stays in the table editor. No remount happens, so restore the cell's display by hand.
          el.classList.remove("cm-lp-cell-editing");
          el.removeAttribute("contenteditable");
          paintCellDisplay(el, r, c, cur);
          if (!commit || keyboardSession) { selected.clear(); selected.add(`${r},${c}`); anchor = [r, c]; applySel(); }
          if (keyboardSession) table.focus({ preventScroll: true });
          return;
        }
        // A typed `<br>` is a break, unless the cell already showed one as text.
        const typed = stripZeroWidth(read);
        const text = pipeCellToText(cur.text) === cur.text ? pipeCellToText(typed) : typed;
        const next: Grid = grid.map((row) => row.map((cl) => (cl ? { ...cl } : null)));
        const target = next[r]?.[c];
        if (target) target.text = text;
        if (keyboardSession) resumeKeyboardCell = [r, c]; // the re-mount picks the cell back up
        apply(next);
        resumeKeyboardCell = null; // unchanged text causes no remount, so don't leak into a later one
        if (keyboardSession && table.isConnected) table.focus({ preventScroll: true });
      };
      // Focus moving into the link popover is not a commit.
      const onBlur = (e: FocusEvent) => {
        const to = e.relatedTarget as HTMLElement | null;
        if (to && to.closest?.(".cm-lp-cell-link-popover")) return;
        finish(true);
      };
      let plainPaste = false; // Ctrl+Shift+V requests the next paste be plain (skip linkify)
      const onKey = (ev: KeyboardEvent) => {
        ev.stopPropagation(); // keep keystrokes off the table drag/select handlers
        if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && (ev.key === "v" || ev.key === "V")) plainPaste = true;
        // The browser's own "select all" takes the whole page the table stands in.
        if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === "a") { ev.preventDefault(); window.getSelection()?.selectAllChildren(el); return; }
        if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); finish(true); }
        else if (ev.key === "Enter" && ev.shiftKey) { ev.preventDefault(); insertBrAtCaret(); }
        else if (ev.key === "Backspace") dropZeroWidthBeforeCaret();
        else if (ev.key === "Escape") { ev.preventDefault(); finish(false); }
        else if (ev.key === "Tab" && keyboardSession) { ev.preventDefault(); finish(true); } // commit, stay in the grid
      };
      const onPaste = (ev: ClipboardEvent) => {
        ev.preventDefault();
        const plain = ev.clipboardData?.getData("text/plain") ?? "";
        // Linkify a pasted URL or rich link. Ctrl+Shift+V skips it.
        const md = plainPaste ? null : linkifyPaste({ text: plain, html: ev.clipboardData?.getData("text/html") ?? "", markdown: ev.clipboardData?.getData(MARKDOWN_TYPE), selectedText: window.getSelection()?.toString() ?? "" });
        plainPaste = false;
        // Rendered <a> now. cellElToText turns it back into `[text](url)` on commit.
        const frag = md != null ? renderCellFragment(md, true) : null;
        // The renderer drops leading spaces, but here they join the text before the caret.
        if (frag && md) frag.prepend(/^[ \t]*/.exec(md)![0]);
        if (frag && caretInLink()) insertTextAtCaret(stripZeroWidth(frag.textContent ?? "")); // a link cannot hold another
        else if (frag) insertInlineDomAtCaret(frag);
        else insertTextAtCaret(plain);
      };
      // The browser would put the drawn cell on the clipboard, without mention targets or link titles. As in
      // the rest of the editor, the plain text is the Markdown source.
      const onCopy = (ev: ClipboardEvent) => {
        const copy = copyCellSelection(el);
        if (!copy || !ev.clipboardData) return;
        ev.preventDefault();
        ev.stopPropagation();
        ev.clipboardData.setData("text/plain", copy.markdown);
        ev.clipboardData.setData(MARKDOWN_TYPE, copy.markdown);
        ev.clipboardData.setData("text/html", copy.html);
        if (ev.type === "cut") document.execCommand("delete"); // unlike a Range edit, Ctrl+Z brings it back
      };
      // Dropping re-creates the dragged elements from HTML, which would leave an atom or a link without its source.
      const onDragStart = (ev: DragEvent) => { if (el.querySelector("[contenteditable=false], a")) ev.preventDefault(); };
      el.addEventListener("blur", onBlur);
      el.addEventListener("keydown", onKey);
      el.addEventListener("paste", onPaste);
      el.addEventListener("copy", onCopy);
      el.addEventListener("cut", onCopy);
      el.addEventListener("dragstart", onDragStart);
    };

    // Display content and resize handles, at mount and after a discarded edit.
    const paintCellDisplay = (el: HTMLElement, r: number, c: number, cell: NonNullable<Grid[number][number]>) => {
      el.replaceChildren();
      if (cell.text) renderCellInline(el, cell.text); else el.textContent = " ";
      if (sized.has(c)) setFixedFit(el, cell.style?.width); else markCellFit(el);
      el.appendChild(resizeHandle("cm-lp-col-resize", r === 0 ? "table-col-resize-" + c : "", (e) => {
        const cols = dragCols(c); // affected set, fixed at drag start (selection can't change mid-drag)
        dragSize(e, "x", cols.flatMap(colCellsOf), cols.length, (px) => applyColWidths(cols, px + "px"));
      }));
      el.appendChild(resizeHandle("cm-lp-row-resize", c === 0 ? "table-row-resize-" + r : "", (e) => {
        const rows = dragRows(r);
        dragSize(e, "y", rows.flatMap(rowCellsOf), rows.length, (px) => applyRowHeights(rows, px + "px"));
      }));
    };

    grid.forEach((row, r) => {
      const trow = document.createElement("tr");
      row.forEach((cell, c) => {
        if (!cell) return; // covered position
        const el = document.createElement(cell.header ? "th" : "td");
        if (cell.colspan > 1) el.colSpan = cell.colspan;
        if (cell.rowspan > 1) el.rowSpan = cell.rowspan;
        if (cell.style) el.setAttribute("style", styleToCss(cell.style)); // render style live (allowlisted)
        const key = `${r},${c}`;
        el.dataset.cellkey = key;
        cellEls.set(key, el);
        paintCellDisplay(el, r, c, cell);
        // Rectangular drag-select.
        el.addEventListener("pointerdown", (e) => {
          if (editing) return; // a cell is being typed into: let the browser place the caret
          e.preventDefault();
          e.stopPropagation();
          keyboardSession = false; // the pointer took over
          dragging = true;
          // The toolbar can appear over cells being dragged across, so it takes no pointer events mid-drag.
          bar.style.pointerEvents = "none";
          anchor = [r, c];
          setRect(r, c, r, c);
          table.focus({ preventScroll: true }); // so a following keystroke lands on the selected cell
          const end = () => { dragging = false; bar.style.pointerEvents = ""; window.removeEventListener("pointerup", end); };
          window.addEventListener("pointerup", end);
        });
        // Double-click edits the cell.
        el.addEventListener("dblclick", (e) => { e.preventDefault(); e.stopPropagation(); beginEdit(el, r, c); });
        trow.appendChild(el);
      });
      table.appendChild(trow);
    });
    // A click selects or edits a cell. On a link the browser would also leave the page. As in the rest of
    // the editor, Ctrl or Cmd opens it in a new tab.
    table.addEventListener("click", (e) => {
      const link = (e.target as HTMLElement).closest?.<HTMLAnchorElement>("a[href]");
      if (!link) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) window.open(link.href, "_blank", "noopener,noreferrer");
    });
    table.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const t = (e.target as HTMLElement)?.closest?.("[data-cellkey]") as HTMLElement | null;
      if (t?.dataset.cellkey) { const [r, c] = t.dataset.cellkey.split(",").map(Number) as [number, number]; setRect(anchor[0], anchor[1], r, c); }
    });
    // Arrows (hjkl in vim) move, Tab walks in reading order, Enter / F2 (i / a) edit, Esc or Ctrl+Enter
    // return to the document. A merged cell is one stop.
    const originOf = (r: number, c: number): [number, number] | null => {
      if (r < 0 || c < 0 || r >= grid.length || c >= ncols) return null;
      if (grid[r]?.[c]) return [r, c];
      for (let rr = 0; rr <= r; rr++) {
        for (let cc = 0; cc <= c; cc++) {
          const cell = grid[rr]?.[cc];
          if (cell && rr + cell.rowspan > r && cc + cell.colspan > c) return [rr, cc];
        }
      }
      return null;
    };
    const selectCell = (r: number, c: number) => {
      anchor = [r, c];
      setRect(r, c, r, c);
      cellEls.get(`${r},${c}`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    const step = (dr: number, dc: number) => {
      const [r0, c0] = anchor;
      const cell = grid[r0]?.[c0];
      const r = dr > 0 ? r0 + (cell?.rowspan ?? 1) : r0 + dr;
      const c = dc > 0 ? c0 + (cell?.colspan ?? 1) : c0 + dc;
      const to = originOf(r, c);
      if (to) selectCell(to[0], to[1]);
    };
    const origins = () => [...cellEls.keys()].map((k) => k.split(",").map(Number) as [number, number]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const walk = (dir: 1 | -1) => {
      const all = origins();
      const i = all.findIndex(([r, c]) => r === anchor[0] && c === anchor[1]);
      const to = all[i + dir];
      if (to) selectCell(to[0], to[1]);
    };
    table.addEventListener("focus", () => {
      // Focus with nothing selected means keyboard (a pointer selects first).
      if (editing || selected.size) return;
      keyboardSession = true;
      selectCell(anchor[0], anchor[1]);
    });
    table.addEventListener("keydown", (e) => {
      if (editing) return;
      if (e.key === "Escape" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        e.stopPropagation();
        host.exit();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const vim = vimNormalAround(table);
      const move: Record<string, [number, number]> = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] };
      if (vim) Object.assign(move, { h: [0, -1], l: [0, 1], k: [-1, 0], j: [1, 0] });
      const mv = move[e.key];
      if (mv) {
        e.preventDefault();
        e.stopImmediatePropagation();
        keyboardSession = true;
        if (!selected.size) selectCell(anchor[0], anchor[1]); else step(mv[0], mv[1]);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        e.stopImmediatePropagation();
        keyboardSession = true;
        if (!selected.size) selectCell(anchor[0], anchor[1]); else walk(e.shiftKey ? -1 : 1);
        return;
      }
      if (!vim || !selected.size) return;
      if (e.key === "i" || e.key === "a") {
        e.preventDefault();
        e.stopImmediatePropagation();
        keyboardSession = true;
        const el = cellEls.get(`${anchor[0]},${anchor[1]}`);
        if (el) beginEdit(el, anchor[0], anchor[1], undefined, e.key === "i");
        return;
      }
      // Other characters are unsupported vim commands, never cell text.
      if (e.key.length === 1) { e.preventDefault(); e.stopImmediatePropagation(); }
    });
    // Select-then-type: a printable key replaces the selected cell's content.
    table.addEventListener("keydown", (e) => {
      if (editing || !selected.size) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "Enter" || e.key === "F2") {
        e.preventDefault();
        const el = cellEls.get(`${anchor[0]},${anchor[1]}`);
        if (el) beginEdit(el, anchor[0], anchor[1]);
        return;
      }
      if (e.key.length !== 1 || e.key === " ") return;
      e.preventDefault();
      const el = cellEls.get(`${anchor[0]},${anchor[1]}`);
      if (el) beginEdit(el, anchor[0], anchor[1], e.key);
    });
    // Paste onto a selected cell replaces its content. The editor's paste handler ignores events while the
    // table has focus. Ctrl+Shift+V skips linkify.
    let tablePlainPaste = false;
    table.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "v" || e.key === "V")) tablePlainPaste = true;
    }, true);
    table.addEventListener("paste", (e) => {
      if (editing || !selected.size) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const plain = e.clipboardData?.getData("text/plain") ?? "";
      const md = tablePlainPaste ? null : linkifyPaste({ text: plain, html: e.clipboardData?.getData("text/html") ?? "", markdown: e.clipboardData?.getData(MARKDOWN_TYPE), selectedText: "" });
      tablePlainPaste = false;
      const el = cellEls.get(`${anchor[0]},${anchor[1]}`);
      if (el) beginEdit(el, anchor[0], anchor[1], md ?? plain);
    }, true);

    const apply = (next: Grid) => {
      // Always write the :::table form (the host demotes to a pipe table when it can), keeping `align`.
      host.replaceSource(asMacroSource(tableFence(tableAlignOf(host.getSource())) + "\n" + toHtml(next) + "\n:::"));
    };
    // Position the toolbar at the first selected cell, or hide it.
    const updateToolbar = () => {
      // In keyboard sessions it would only cover the cells.
      if (!selected.size || keyboardSession) { bar.style.display = "none"; return; }
      bar.style.display = "flex";
      colOps.style.display = "inline-flex";
      rowOps.style.display = "inline-flex";
      const cellEl = cellEls.get([...selected][0]!);
      if (!cellEl) return;
      const wrapRect = container.getBoundingClientRect();
      const cellRect = cellEl.getBoundingClientRect();
      // Above the cell, or below if there is no room.
      const above = cellRect.top - wrapRect.top - bar.offsetHeight - 6;
      bar.style.top = (above >= 0 ? above : cellRect.bottom - wrapRect.top + 6) + "px";
      // Clamped inside the container and viewport.
      const barW = bar.offsetWidth;
      const containerMax = container.clientWidth - barW - 2; // 2px for the container border
      const viewportMax = window.innerWidth - 4 - barW - wrapRect.left; // bar.left is relative to wrap
      const maxLeft = Math.max(0, Math.min(containerMax, viewportMax));
      bar.style.left = Math.max(0, Math.min(cellRect.left - wrapRect.left, maxLeft)) + "px";
    };
    const coords = () => [...selected].map((s) => s.split(",").map(Number) as [number, number]);
    // Undefined clears a key. An empty style becomes undefined so the cell can demote to a pipe cell.
    const patchStyle = (patch: Partial<CellStyle>) => {
      const cs = coords();
      if (!cs.length) return;
      const next: Grid = grid.map((row) => row.map((c) => (c ? { ...c, style: c.style ? { ...c.style } : undefined } : null)));
      for (const [r, c] of cs) {
        const cell = next[r]?.[c];
        if (!cell) continue;
        const s: CellStyle = { ...(cell.style ?? {}), ...patch };
        (Object.keys(s) as (keyof CellStyle)[]).forEach((k) => s[k] === undefined && delete s[k]);
        cell.style = Object.keys(s).length ? s : undefined;
      }
      apply(next);
    };
    // Width goes on the column's header cell.
    const applyColWidths = (cols: number[], width: string) => {
      const next: Grid = grid.map((row) => row.map((cell) => (cell ? { ...cell, style: cell.style ? { ...cell.style } : undefined } : null)));
      for (const c of cols) { const head = next[0]?.[c]; if (head) head.style = { ...(head.style ?? {}), width }; }
      apply(next);
    };
    // Height goes on the row's first cell.
    const applyRowHeights = (rows: number[], height: string) => {
      const next: Grid = grid.map((row) => row.map((cell) => (cell ? { ...cell, style: cell.style ? { ...cell.style } : undefined } : null)));
      for (const r of rows) { const first = (next[r] ?? []).find((cell): cell is NonNullable<typeof cell> => !!cell); if (first) first.style = { ...(first.style ?? {}), height }; }
      apply(next);
    };
    // Toggle <th> / <td>.
    headerBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const cs = coords();
      if (!cs.length) return;
      const allHeader = cs.every(([r, c]) => grid[r]?.[c]?.header);
      const next: Grid = grid.map((row) => row.map((cell) => (cell ? { ...cell } : null)));
      for (const [r, c] of cs) { const cell = next[r]?.[c]; if (cell) cell.header = !allHeader; }
      apply(next);
    });
    colInsL.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); if (selCol >= 0) apply(insertColAt(grid, selCol)); });
    colInsR.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); if (selCol >= 0) apply(insertColAt(grid, selColEnd + 1)); }); // after the selection's right edge
    colDel.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); if (selCol >= 0) apply(deleteColAt(grid, selCol)); });
    rowInsT.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); if (selRow >= 0) apply(insertRowAt(grid, selRow)); });
    rowInsB.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); if (selRow >= 0) apply(insertRowAt(grid, selRowEnd + 1)); }); // below the selection's bottom edge
    rowDel.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); if (selRow >= 0) apply(deleteRowAt(grid, selRow)); });
    alignL.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); patchStyle({ align: "left" }); });
    alignC.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); patchStyle({ align: "center" }); });
    alignR.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); patchStyle({ align: "right" }); });
    mergeBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const cs = coords();
      if (cs.length < 2) return;
      const rs = cs.map((x) => x[0]);
      const colsS = cs.map((x) => x[1]);
      apply(mergeRect(grid, Math.min(...rs), Math.min(...colsS), Math.max(...rs), Math.max(...colsS)));
    });
    unmergeBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const cs = coords();
      if (cs.length !== 1) return;
      apply(unmergeAt(grid, cs[0]![0], cs[0]![1]));
    });
    doneBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      host.exit();
    });

    const box = tableScrollBox(table); // a table too wide for the page scrolls here too
    box.addEventListener("scroll", () => updateToolbar());
    container.append(bar, box);
    // Restore focus after a commit re-mounted the grid in a keyboard session. Runs last because selecting
    // a cell positions the toolbar.
    if (resumeKeyboardCell) {
      const [rr, cc] = resumeKeyboardCell;
      resumeKeyboardCell = null;
      const at = originOf(rr, cc);
      if (at) {
        keyboardSession = true;
        selectCell(at[0], at[1]);
        queueMicrotask(() => { if (table.isConnected) table.focus({ preventScroll: true }); });
      }
    }
    return { destroy() { /* no resources beyond the DOM, which the host removes */ } };
  },
};
