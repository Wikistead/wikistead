// Table grid shared by GFM pipes and :::table HTML: origin cells, null where covered by a span.

import { pipeCellToText, textToPipeCell } from "@wikistead/macro-render";

// Styling pipes can't express (promotes to :::table). Strict allowlist of properties and values: this
// is the XSS boundary for :::table HTML, including hand-edited source.
export interface CellStyle {
  bg?: string;
  color?: string;
  width?: string;
  height?: string;
  align?: "left" | "center" | "right";
}
export interface TCell {
  text: string; // inline text, <br> for newlines
  header: boolean;
  colspan: number;
  rowspan: number;
  style?: CellStyle;
}
export type Grid = (TCell | null)[][]; // null: covered by a span

// Hex or theme var() only (no url()/javascript:/expr). Width is a number plus px or %.
const COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$|^var\(--[a-z0-9-]+\)$/i;
const WIDTH_RE = /^\d{1,5}(?:px|%)$/;
const ALIGNS = new Set(["left", "center", "right"]);

// The only way style enters the grid.
export function sanitizeStyle(raw: string): CellStyle | undefined {
  const out: CellStyle = {};
  for (const decl of raw.split(";")) {
    const i = decl.indexOf(":");
    if (i < 0) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const val = decl.slice(i + 1).trim();
    if (!val) continue;
    if ((prop === "background" || prop === "background-color") && COLOR_RE.test(val)) out.bg = val;
    else if (prop === "color" && COLOR_RE.test(val)) out.color = val;
    else if (prop === "width" && WIDTH_RE.test(val)) out.width = val;
    else if (prop === "height" && WIDTH_RE.test(val)) out.height = val;
    else if (prop === "text-align" && ALIGNS.has(val.toLowerCase())) out.align = val.toLowerCase() as CellStyle["align"];
  }
  return Object.keys(out).length ? out : undefined;
}

export function styleToCss(s: CellStyle): string {
  const p: string[] = [];
  if (s.bg) p.push(`background:${s.bg}`);
  if (s.color) p.push(`color:${s.color}`);
  if (s.width) p.push(`width:${s.width}`);
  if (s.height) p.push(`height:${s.height}`);
  if (s.align) p.push(`text-align:${s.align}`);
  return p.join(";");
}

const clampSpan = (v: string | null): number => {
  const n = v && /^\d+$/.test(v) ? Number(v) : 1;
  return n >= 1 && n <= 1000 ? n : 1;
};
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unesc = (s: string) => s.replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

// Cell text ⇄ HTML. Newline (`<br>`) is the only markup kept. Everything else is escaped out and
// stripped in. Must round-trip exactly.
export function cellTextToHtml(text: string): string {
  return esc(text).replace(/\n/g, "<br>");
}
export function htmlToCellText(html: string): string {
  // <br> before unesc strips other tags.
  return unesc(html.replace(/<br\s*\/?>/gi, "\n"));
}

// Split a table row into the text of its cells, dropping the outer pipes. `<br>` becomes a newline.
export function splitPipeRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1); // trailing bar, but not an escaped \|
  // Split on unescaped `|` only, then unescape.
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") { cur += "|"; i++; continue; } // escaped pipe → literal
    if (s[i] === "|") { cells.push(cur); cur = ""; continue; }
    cur += s[i];
  }
  cells.push(cur);
  return cells.map((c) => pipeCellToText(c.trim()));
}
const isDelim = (cells: string[]) => cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));

const delimAlign = (cell: string | undefined): CellStyle["align"] =>
  !cell ? undefined : cell.startsWith(":") ? (cell.endsWith(":") && cell.length > 1 ? "center" : "left") : cell.endsWith(":") ? "right" : undefined;
// The align of the delimiter row's columns, or null when `cells` is not a delimiter row.
export function delimiterAligns(cells: string[]): CellStyle["align"][] | null {
  return isDelim(cells) ? cells.map(delimAlign) : null;
}

// Row 0 is the header and all spans are 1. The outer pipes are optional. A column's align goes on each
// of its cells, so it survives the :::table form.
export function parsePipe(src: string): Grid {
  const lines = src.split("\n").map((l) => l.trim()).filter((l) => l.includes("|"));
  const rows: string[][] = [];
  let hasHeader = false;
  let aligns: CellStyle["align"][] = [];
  for (let i = 0; i < lines.length; i++) {
    const cells = splitPipeRow(lines[i]!);
    if (i === 1 && isDelim(cells)) { hasHeader = true; aligns = cells.map(delimAlign); continue; }
    rows.push(cells);
  }
  const ncols = rows.reduce((m, r) => Math.max(m, r.length), 0);
  return rows.map((r, ri) => {
    const out: (TCell | null)[] = [];
    for (let c = 0; c < ncols; c++) out.push({ text: r[c] ?? "", header: hasHeader && ri === 0, colspan: 1, rowspan: 1, ...alignStyle(aligns[c]) });
    return out;
  });
}

// Parses either `:::table` or a pipe table source.
export function parseTableSource(src: string): Grid {
  const lines = src.split("\n");
  if (lines[0]?.trimStart().startsWith(":::")) {
    let end = lines.length;
    if (lines[end - 1]?.trim() === ":::") end -= 1;
    return parseHtml(lines.slice(1, end).join("\n"));
  }
  return parsePipe(src);
}

// String-based so it runs in node tests. Text is later set via textContent.
export function parseHtml(html: string): Grid {
  const grid: Grid = [];
  const inner = /<table[^>]*>([\s\S]*?)<\/table>/i.exec(html)?.[1] ?? html;
  const trs = inner.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) ?? [];
  for (let r = 0; r < trs.length; r++) {
    grid[r] = grid[r] ?? [];
    let c = 0;
    const cellRe = /<(t[hd])\b([^>]*)>([\s\S]*?)<\/\1>/gi;
    let m: RegExpExecArray | null;
    while ((m = cellRe.exec(trs[r]!))) {
      while (grid[r]![c] !== undefined) c++; // covered by a rowspan
      const attrs = m[2]!;
      const colspan = clampSpan(/colspan\s*=\s*"?(\d+)"?/i.exec(attrs)?.[1] ?? null);
      const rowspan = clampSpan(/rowspan\s*=\s*"?(\d+)"?/i.exec(attrs)?.[1] ?? null);
      const style = sanitizeStyle(/style\s*=\s*"([^"]*)"/i.exec(attrs)?.[1] ?? ""); // allowlist
      grid[r]![c] = { text: htmlToCellText(m[3]!).trim(), header: m[1]!.toLowerCase() === "th", colspan, rowspan, ...(style ? { style } : {}) };
      for (let dr = 0; dr < rowspan; dr++) {
        for (let dc = 0; dc < colspan; dc++) {
          if (dr === 0 && dc === 0) continue;
          grid[r + dr] = grid[r + dr] ?? [];
          grid[r + dr]![c + dc] = null;
        }
      }
      c += colspan;
    }
  }
  // Fill ragged holes.
  const ncols = grid.reduce((m, row) => Math.max(m, row.length), 0);
  for (const row of grid) for (let c = 0; c < ncols; c++) if (row[c] === undefined) row[c] = { text: "", header: false, colspan: 1, rowspan: 1 };
  return grid;
}

export function hasSpans(grid: Grid): boolean {
  return grid.some((row) => row.some((cell) => cell && (cell.colspan > 1 || cell.rowspan > 1)));
}

const alignStyle = (align: CellStyle["align"]): { style?: CellStyle } => (align ? { style: { align } } : {});
// The align every cell of column `c` shares, if any. A pipe table can carry only that.
function columnAlign(grid: Grid, c: number): CellStyle["align"] {
  const aligns = new Set(grid.map((row) => row[c]).filter((cell) => !!cell).map((cell) => cell.style?.align));
  return aligns.size === 1 ? [...aligns][0] : undefined;
}
// Style a pipe table can't carry.
const hasStyle = (grid: Grid): boolean =>
  grid.some((row) => row.some((cell, c) => cell?.style && (Object.keys(cell.style).some((k) => k !== "align") || cell.style.align !== columnAlign(grid, c))));
// Pipes only have a header row 0.
const complexHeader = (grid: Grid): boolean => grid.some((row, r) => r > 0 && row.some((c) => c && c.header));
// Text whose line breaks a pipe row can't carry.
const hasUnpipeableText = (grid: Grid): boolean => grid.some((row) => row.some((c) => c && textToPipeCell(c.text) === null));
export function toHtml(grid: Grid): string {
  let s = "<table>";
  for (const row of grid) {
    s += "<tr>";
    for (const cell of row) {
      if (!cell) continue;
      const tag = cell.header ? "th" : "td";
      const cs = cell.colspan > 1 ? ` colspan="${cell.colspan}"` : "";
      const rs = cell.rowspan > 1 ? ` rowspan="${cell.rowspan}"` : "";
      const st = cell.style ? ` style="${styleToCss(cell.style)}"` : "";
      s += `<${tag}${cs}${rs}${st}>${cellTextToHtml(cell.text)}</${tag}>`;
    }
    s += "</tr>";
  }
  return s + "</table>";
}

const DELIM = { none: "---", left: ":---", center: ":---:", right: "---:" };
// Span-free grid. Row 0 is the header. A `|` in the text is escaped, or it would start a new cell.
export function toPipe(grid: Grid): string {
  if (!grid.length) return "";
  const ncols = grid[0]!.length;
  const row = (cells: (TCell | null)[]) => "| " + cells.map((c) => (c ? (textToPipeCell(c.text) ?? c.text).replace(/\|/g, "\\|") : "")).join(" | ") + " |";
  const out = [row(grid[0]!), "| " + Array.from({ length: ncols }, (_, c) => DELIM[columnAlign(grid, c) ?? "none"]).join(" | ") + " |"];
  for (let r = 1; r < grid.length; r++) out.push(row(grid[r]!));
  return out.join("\n");
}

// Merge the rectangle into its top-left origin, concatenating texts.
export function mergeRect(grid: Grid, r1: number, c1: number, r2: number, c2: number): Grid {
  const g = grid.map((row) => row.map((cell) => (cell ? { ...cell } : null)));
  const origin = g[r1]?.[c1];
  if (!origin) return g;
  const texts: string[] = [];
  for (let r = r1; r <= r2; r++) {
    for (let c = c1; c <= c2; c++) {
      const cell = g[r]?.[c];
      if (cell && cell.text) texts.push(cell.text);
      if (!(r === r1 && c === c1)) g[r]![c] = null;
    }
  }
  origin.text = texts.join(" ");
  origin.colspan = c2 - c1 + 1;
  origin.rowspan = r2 - r1 + 1;
  return g;
}

// Back to 1×1 cells.
export function unmergeAt(grid: Grid, r: number, c: number): Grid {
  const g = grid.map((row) => row.map((cell) => (cell ? { ...cell } : null)));
  const origin = g[r]?.[c];
  if (!origin) return g;
  const { colspan, rowspan, header } = origin;
  for (let dr = 0; dr < rowspan; dr++) {
    for (let dc = 0; dc < colspan; dc++) {
      if (dr === 0 && dc === 0) continue;
      g[r + dr]![c + dc] = { text: "", header, colspan: 1, rowspan: 1, ...alignStyle(columnAlign(grid, c + dc)) };
    }
  }
  origin.colspan = 1;
  origin.rowspan = 1;
  return g;
}

const cloneGrid = (grid: Grid): Grid => grid.map((row) => row.map((cell) => (cell ? { ...cell } : null)));
const ncolsOf = (grid: Grid): number => grid.reduce((m, r) => Math.max(m, r.length), 0);
// Fill holes left by span bookkeeping.
function normalizeGrid(grid: Grid): Grid {
  const n = ncolsOf(grid);
  for (const row of grid) for (let c = 0; c < n; c++) if (row[c] === undefined) row[c] = { text: "", header: false, colspan: 1, rowspan: 1 };
  return grid;
}

// Insert a column before `at`. A cell spanning the boundary widens.
export function insertColAt(grid: Grid, at: number): Grid {
  const g = cloneGrid(grid);
  for (const row of g) {
    let inside = false;
    for (let c = at - 1; c >= 0; c--) {
      const cell = row[c];
      if (cell) { if (c + cell.colspan > at) { cell.colspan += 1; inside = true; } break; }
    }
    const nb = row[at] ?? row[at - 1] ?? row.find((c) => c);
    row.splice(at, 0, inside ? null : { text: "", header: !!nb?.header, colspan: 1, rowspan: 1 });
  }
  return normalizeGrid(g);
}

// Insert a row before `at`. A cell spanning the boundary grows.
export function insertRowAt(grid: Grid, at: number): Grid {
  const g = cloneGrid(grid);
  const n = ncolsOf(g);
  const newRow: (TCell | null)[] = [];
  for (let c = 0; c < n; c++) {
    let inside = false;
    for (let r = at - 1; r >= 0; r--) {
      const cell = g[r]?.[c];
      if (cell) { if (r + cell.rowspan > at) { cell.rowspan += 1; inside = true; } break; }
    }
    newRow.push(inside ? null : { text: "", header: false, colspan: 1, rowspan: 1, ...alignStyle(columnAlign(grid, c)) });
  }
  g.splice(at, 0, newRow);
  return normalizeGrid(g);
}

// A spanning cell shrinks. An origin at `at` moves its data to the next slot.
export function deleteColAt(grid: Grid, at: number): Grid {
  if (ncolsOf(grid) <= 1) return cloneGrid(grid); // keep the last column
  const g = cloneGrid(grid);
  for (const row of g) {
    const cell = row[at];
    if (cell && cell.colspan > 1) row[at + 1] = { ...cell, colspan: cell.colspan - 1 };
    else if (!cell) {
      for (let c = at - 1; c >= 0; c--) { const o = row[c]; if (o) { if (c + o.colspan > at) o.colspan -= 1; break; } }
    }
    row.splice(at, 1);
  }
  return normalizeGrid(g);
}

// Symmetric to deleteColAt.
export function deleteRowAt(grid: Grid, at: number): Grid {
  if (grid.length <= 1) return cloneGrid(grid); // keep the last row
  const g = cloneGrid(grid);
  const n = ncolsOf(g);
  for (let c = 0; c < n; c++) {
    const cell = g[at]?.[c];
    if (cell && cell.rowspan > 1) { if (g[at + 1]) g[at + 1]![c] = { ...cell, rowspan: cell.rowspan - 1 }; }
    else if (!cell) {
      for (let r = at - 1; r >= 0; r--) { const o = g[r]?.[c]; if (o) { if (r + o.rowspan > at) o.rowspan -= 1; break; } }
    }
  }
  g.splice(at, 1);
  return normalizeGrid(g);
}

// Pipe-representable: no spans, no body header, no cell style but a whole column's align.
export function representableAsPipe(grid: Grid): boolean {
  return !hasSpans(grid) && !hasStyle(grid) && !complexHeader(grid) && !hasUnpipeableText(grid);
}

// What toHtml writes, plus the grouping tags. Anything else in a cell or around it would be dropped.
const HTML_CELL = /<(t[hd])((?:\s+[a-z]+\s*=\s*"[^"]*")*)\s*>((?:[^<]|<br\s*\/?>)*)<\/\1\s*>/gi;
const HTML_ATTR = /([a-z]+)\s*=\s*"([^"]*)"/gi;
const ENTITY = /&(?!(?:amp|lt|gt|quot);)(?:#\w+|[a-z][a-z0-9]*);/i;
function attrSurvives(name: string, value: string): boolean {
  if (name === "colspan" || name === "rowspan") return String(clampSpan(value)) === value;
  if (name !== "style") return false;
  const kept = sanitizeStyle(value);
  return value.split(";").filter((d) => d.trim()).length === Object.keys(kept ?? {}).length;
}
function htmlSurvives(html: string): boolean {
  let ok = !ENTITY.test(html);
  const rest = html.replace(HTML_CELL, (_m, _tag, attrs: string) => {
    for (const [, name, value] of attrs.matchAll(HTML_ATTR)) if (!attrSurvives(name!.toLowerCase(), value!)) ok = false;
    return "";
  });
  return ok && /^(?:<table>)?(?:<tr><\/tr>)*(?:<\/table>)?$/i.test(rest.replace(/\s+|<\/?(?:thead|tbody|tfoot)>/gi, ""));
}

// Whether the grid holds everything `source` (whole lines) says. The table editor rewrites the whole
// block, so a table it can't hold must be edited as text: other HTML in a cell, a label, or a table
// indented or quoted inside a list or a quote.
export function tableSourceEditable(source: string): boolean {
  const lines = source.split("\n");
  if (/^:{3,}/.test(lines[0]!)) {
    if (!/^:{3,}[ \t]*table[ \t]*(?:\{[ \t]*(?:align=("?)(?:left|right|center)\1)?[ \t]*\})?[ \t]*$/.test(lines[0]!)) return false;
    const closed = lines.length > 1 && /^:{3,}[ \t]*$/.test(lines[lines.length - 1]!);
    return htmlSurvives(lines.slice(1, closed ? -1 : undefined).join("\n"));
  }
  if (/^(?:[\s>]|[-*+]\s|\d+[.)]\s)/.test(lines[0]!)) return false;
  return lines.length > 1 && isDelim(splitPipeRow(lines[1]!));
}

// Lowest tier that can represent the grid.
export function serialize(grid: Grid): { tier: "pipe" | "html"; text: string } {
  return representableAsPipe(grid) ? { tier: "pipe", text: toPipe(grid) } : { tier: "html", text: toHtml(grid) };
}

// `:::table{align=center|right}`. `left` writes nothing. It lives here to avoid a cycle with table-edit.ts.
export type TableAlign = "left" | "center" | "right";
export function tableAlignOf(source: string): TableAlign {
  const firstLine = source.split("\n", 1)[0] ?? "";
  const m = /^:{3,}[ \t]*table[ \t]*(?:\[[^\]]*\])?[ \t]*\{([^}]*)\}/.exec(firstLine.trimStart());
  const a = m ? /(?:^|\s)align=("?)(left|right|center)\1(?:\s|$)/.exec(m[1]!)?.[2] : undefined;
  // Tables default to left (unlike diagrams), or `align=center` couldn't be written.
  return a === "left" || a === "right" || a === "center" ? a : "left";
}
// Left omits the attribute so untagged tables round-trip.
export function tableFence(align: TableAlign): string {
  return align === "left" ? ":::table" : `:::table{align=${align}}`;
}
