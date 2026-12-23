import type { DirectiveMacro, MacroTier, MacroLevel } from "./registry";
import { asMacroSource } from "./registry";
import { parseHtml, styleToCss, parseTableSource, toHtml, toPipe, representableAsPipe, tableAlignOf, tableFence, type Grid } from "./table-model";
import { renderCellInline } from "./table-cell-dom";
import { markTableFit, setFixedFit, sizedColumns, tableScrollBox } from "./table-fit";
import { tableInlineEditor } from "../live-preview/table-edit";
import { unsafeHtml } from "./safe-html";
import { macroPlaceholder, showPlaceholder } from "./placeholder";
import { tableHtmlRender } from "@wikistead/macro-render";

// GFM pipes are the most portable level, :::table HTML the richest. The shared grid lets the host
// demote once merges and styling are gone.
const PIPE: MacroLevel = { id: "pipe", layer: "gfm" };
const HTML: MacroLevel = { id: "html", layer: "directive" };

export const tableTier: MacroTier = {
  levels: [PIPE, HTML],
  canRepresentAt(source, level) {
    if (level.id === HTML.id) return true; // HTML expresses any grid
    // Pipes can't carry table alignment.
    return representableAsPipe(parseTableSource(source)) && tableAlignOf(String(source)) === "left";
  },
  toLevel(source, level) {
    const grid = parseTableSource(source);
    const align = tableAlignOf(String(source)); // preserved across re-serialization
    return asMacroSource(level.id === PIPE.id ? toPipe(grid) : tableFence(align) + "\n" + toHtml(grid) + "\n:::");
  },
};

// :::table: an HTML <table> body (spans), edited inline.

// Cell text goes through DOM nodes, only integer spans are emitted. Shared by read and edit renders.
export function gridToTable(grid: Grid): HTMLTableElement {
  const out = document.createElement("table");
  out.className = "cm-lp-table cm-lp-table-merged";
  const sized = sizedColumns(grid);
  for (const row of grid) {
    const tr = document.createElement("tr");
    for (const [c, cell] of row.entries()) {
      if (!cell) continue; // covered
      const el = document.createElement(cell.header ? "th" : "td");
      renderCellInline(el, cell.text); // inline marks
      if (cell.colspan > 1) el.colSpan = cell.colspan;
      if (cell.rowspan > 1) el.rowSpan = cell.rowspan;
      if (cell.style) el.setAttribute("style", styleToCss(cell.style)); // already allowlisted
      if (sized.has(c)) setFixedFit(el, cell.style?.width); // after the style attribute, which it extends
      tr.appendChild(el);
    }
    out.appendChild(tr);
  }
  markTableFit(out);
  return out;
}

export function renderHtmlTable(html: string): HTMLTableElement {
  return gridToTable(parseHtml(html));
}

export const tableMacro: DirectiveMacro = {
  kind: "directive",
  name: "table",
  // No slash entry, so reuse the palette name.
  nameKey: "palette.table",
  exportFidelity: "preserve", // HTML is valid Markdown
  richEditUI: { present: "inline", editor: tableInlineEditor }, // no modal
  tier: tableTier, // auto-demotes pipe ⟷ :::table
  liveRender: (body) => {
    const el = renderHtmlTable(body);
    el.setAttribute("data-testid", "macro-table");
    // Caption so an empty table is visible. It stays a <table> for the editor.
    if (el.rows.length === 0) {
      const caption = document.createElement("caption");
      caption.className = "cm-lp-macro-empty";
      showPlaceholder(caption, tableMacro, "empty-edit");
      el.appendChild(caption);
    }
    // Same scroll box as pipe tables. The testid stays on the <table>.
    return tableScrollBox(el);
  },
  // HTML body round-trips as is. The server export pipeline must sanitize it before serving others.
  htmlRender: tableHtmlRender,
};
