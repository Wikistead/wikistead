// Column widths. A table wraps to fit, scrolling (`.cm-lp-table-scroll`) only when columns would be
// unreadable. CSS alone can't (`anywhere` breaks words, `break-word` lets URLs widen), so cells are
// marked by content and styles/prose.css applies:
//   short  date, number, yes/no: never wraps
//   words  prose: wraps between words
//   fixed  author-set width
//   (none) has a long unbreakable token: may break anywhere

import type { Grid } from "./table-model";

const SHORT_LIMIT = 12; // half-width units, e.g. "2026-12-22" or six CJK characters
const WORD_LIMIT = 16; // longest token kept whole on a phone
const DENSE_COLUMNS = 7; // from here columns don't fit a printed sheet unwrapped

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u;

function units(text: string): number {
  let n = 0;
  for (const ch of text) n += WIDE.test(ch) ? 2 : 1;
  return n;
}

function cellLines(cell: HTMLElement): string[] {
  const lines = [""];
  for (const node of Array.from(cell.childNodes)) {
    if (node.nodeName === "BR") lines.push("");
    else lines[lines.length - 1] += node.textContent ?? "";
  }
  return lines.map((l) => l.trim());
}

export function markCellFit(cell: HTMLElement): void {
  if (cell.dataset.fit === "fixed") return;
  const lines = cellLines(cell);
  if (lines.every((l) => units(l) <= SHORT_LIMIT)) { cell.dataset.fit = "short"; return; }
  // CJK breaks anywhere, so only narrow runs are tokens.
  const tokens = lines.flatMap((l) => l.split(/\s+/)).flatMap((t) => t.split(WIDE));
  if (tokens.every((t) => units(t ?? "") <= WORD_LIMIT)) cell.dataset.fit = "words";
  else delete cell.dataset.fit;
}

export function markTableFit(table: HTMLTableElement): void {
  let columns = 0;
  for (const row of Array.from(table.rows)) {
    let n = 0;
    for (const cell of Array.from(row.cells)) { markCellFit(cell); n += cell.colSpan || 1; }
    columns = Math.max(columns, n);
  }
  if (columns >= DENSE_COLUMNS) table.dataset.dense = "";
}

// Author-sized columns. The width sits on the header cell only.
export function sizedColumns(grid: Grid): Set<number> {
  const cols = new Set<number>();
  for (const row of grid) row.forEach((cell, c) => { if (cell?.style?.width) cols.add(c); });
  return cols;
}

// Holds both ways. A px width is also a minimum, while a percentage is only a preference.
export function setFixedFit(cell: HTMLElement, width?: string): void {
  cell.dataset.fit = "fixed";
  if (width?.endsWith("px")) cell.style.minWidth = width;
}

export function tableScrollBox(table: HTMLTableElement): HTMLDivElement {
  const box = document.createElement("div");
  box.className = "cm-lp-table-scroll";
  box.appendChild(table);
  return box;
}
