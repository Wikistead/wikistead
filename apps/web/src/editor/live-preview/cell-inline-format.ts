// safeHref is the only URL scheme check for cell links.
import { safeHref } from "../macros/md-render";
import { cellElToText, keepSources, sameLink } from "../macros/table-cell-dom";
import { formatButtonContent } from "./format-preview";

// Inline formatting for a table cell being edited. The cell is a contenteditable, so a mark wraps the
// selection in a real element (createElement, never innerHTML). cellElToText serialises it back.

// Wrapper factory and the tags that count as each mark (cellElToText's aliases). Links go through
// applyCellLink.
type Mark = { id: string; label: string; el: () => HTMLElement; tags: readonly string[] };
export const CELL_MARKS: Mark[] = [
  { id: "bold", label: "B", el: () => document.createElement("strong"), tags: ["STRONG", "B"] },
  { id: "italic", label: "I", el: () => document.createElement("em"), tags: ["EM", "I"] },
  { id: "strike", label: "S", el: () => document.createElement("s"), tags: ["S", "DEL", "STRIKE"] },
  { id: "code", label: "</>", el: () => document.createElement("code"), tags: ["CODE"] },
];

// Whether every visible character in `range` is inside one of `tags`. False when the range has no text.
function rangeFullyMarked(root: HTMLElement, range: Range, tags: readonly string[]): boolean {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let sawText = false;
  for (let t = walker.nextNode(); t; t = walker.nextNode()) {
    if (!range.intersectsNode(t)) continue;
    // Ignore zero-length boundary touches (intersectsNode is inclusive at edges).
    const r = document.createRange();
    r.selectNodeContents(t);
    if (r.compareBoundaryPoints(Range.END_TO_START, range) >= 0 || r.compareBoundaryPoints(Range.START_TO_END, range) <= 0) continue;
    if (!(t.nodeValue ?? "").length) continue;
    // Skip whitespace-only nodes: wrapPerLine leaves edge whitespace outside the mark, so counting it
    // would stop such a selection from toggling off.
    if (isBlankNode(t)) continue;
    sawText = true;
    let marked = false;
    for (let p = t.parentElement; p && p !== root; p = p.parentElement) {
      if (tags.includes(p.tagName)) { marked = true; break; }
    }
    if (!marked) return false;
  }
  return sawText;
}

// Replace every `tags` element inside `root` with its children.
function unwrapTags(root: ParentNode, tags: readonly string[]): void {
  for (const el of Array.from(root.querySelectorAll(tags.map((t) => t.toLowerCase()).join(",")))) {
    el.replaceWith(...Array.from(el.childNodes));
  }
}

// Split boundary `tags` elements so the range edges sit outside them. Otherwise extractContents leaves
// a shell and the content lands back inside the mark. The caller re-ranges between the two markers and
// removes them. mergeAdjacent drops empty shells.
function isolateRangeFromTags(root: HTMLElement, range: Range, tags: readonly string[]): { startMarker: Text; endMarker: Text } {
  const startMarker = document.createTextNode("");
  const endMarker = document.createTextNode("");
  const rEnd = range.cloneRange();
  rEnd.collapse(false);
  rEnd.insertNode(endMarker);
  const rStart = range.cloneRange();
  rStart.collapse(true);
  rStart.insertNode(startMarker);
  // Hoist the start marker.
  while (startMarker.parentElement && startMarker.parentElement !== root && tags.includes(startMarker.parentElement.tagName)) {
    const parent = startMarker.parentElement;
    const pre = parent.cloneNode(false) as HTMLElement;
    while (parent.firstChild && parent.firstChild !== startMarker) pre.appendChild(parent.firstChild);
    parent.parentNode!.insertBefore(pre, parent);
    parent.parentNode!.insertBefore(startMarker, parent);
  }
  // Hoist the end marker.
  while (endMarker.parentElement && endMarker.parentElement !== root && tags.includes(endMarker.parentElement.tagName)) {
    const parent = endMarker.parentElement;
    const post = parent.cloneNode(false) as HTMLElement;
    while (endMarker.nextSibling) post.appendChild(endMarker.nextSibling);
    parent.parentNode!.insertBefore(post, parent.nextSibling);
    parent.parentNode!.insertBefore(endMarker, parent.nextSibling);
  }
  return { startMarker, endMarker };
}

// Merge same-tag siblings and drop empty ones, to avoid `**ab****cd**`. Links only when they are halves of one.
function mergeAdjacent(root: HTMLElement, tags: readonly string[]): void {
  for (const el of Array.from(root.querySelectorAll<HTMLElement>(tags.map((t) => t.toLowerCase()).join(",")))) {
    if (!el.isConnected) continue;
    if (!cellElToText(el).length) { el.remove(); continue; } // an image has no text but is not empty
    let next = el.nextSibling;
    while (next instanceof HTMLElement && next.tagName === el.tagName && (el.tagName !== "A" || sameLink(el, next))) {
      el.append(...Array.from(next.childNodes));
      const gone = next;
      next = gone.nextSibling;
      gone.remove();
    }
  }
}

// Wrap per line: a mark spanning a <br> would become two unclosed `**` runs. Edge whitespace stays
// outside, since CommonMark does not treat `**one **` as emphasis, and blank lines get no wrapper.
const isBlankNode = (n: Node): boolean => n.nodeType === Node.TEXT_NODE && !/[^\s​]/.test(n.nodeValue ?? "");
function wrapPerLine(fragment: DocumentFragment, makeEl: () => HTMLElement): DocumentFragment {
  const out = document.createDocumentFragment();
  let line: Node[] = [];
  const flushLine = () => { if (line.length) wrapLineSegment(out, line, makeEl); line = []; };
  for (const node of Array.from(fragment.childNodes)) {
    if (node instanceof HTMLBRElement) { flushLine(); out.appendChild(node); continue; }
    line.push(node);
  }
  flushLine();
  return out;
}
// ZWSP counts as whitespace here.
function wrapLineSegment(out: DocumentFragment, nodes: Node[], makeEl: () => HTMLElement): void {
  const hasContent = nodes.some((n) => n.nodeType !== Node.TEXT_NODE ? (n.textContent ?? "").length > 0 : !isBlankNode(n));
  if (!hasContent) { for (const n of nodes) out.appendChild(n); return; }
  const seg = nodes.slice();
  if (seg[0]!.nodeType === Node.TEXT_NODE) {
    const v = seg[0]!.nodeValue ?? "";
    const lead = v.length - v.replace(/^[\s​]+/, "").length;
    if (lead === v.length) { out.appendChild(seg.shift()!); }
    else if (lead > 0) { out.appendChild(document.createTextNode(v.slice(0, lead))); (seg[0] as Text).nodeValue = v.slice(lead); }
  }
  let trail: Node | null = null;
  const lastIdx = seg.length - 1;
  if (seg[lastIdx]!.nodeType === Node.TEXT_NODE) {
    const v = seg[lastIdx]!.nodeValue ?? "";
    const tlen = v.length - v.replace(/[\s​]+$/, "").length;
    if (tlen === v.length) { trail = seg.pop()!; }
    else if (tlen > 0) { trail = document.createTextNode(v.slice(v.length - tlen)); (seg[lastIdx] as Text).nodeValue = v.slice(0, v.length - tlen); }
  }
  const wrapper = makeEl();
  for (const n of seg) wrapper.appendChild(n);
  out.appendChild(wrapper);
  if (trail) out.appendChild(trail);
}

// Toggling changes elements but not text, so the selection is kept as cell-text offsets (<br> counts
// as one, as in cellElToText). Reselecting the whole cell would break a second press on a sub-range.
function fragTextLen(node: Node): number {
  let n = 0;
  for (const c of Array.from(node.childNodes)) {
    if (c.nodeType === Node.TEXT_NODE) n += (c.nodeValue ?? "").length;
    else if (c instanceof HTMLBRElement) n += 1;
    else n += fragTextLen(c);
  }
  return n;
}
function cellOffsetOf(el: HTMLElement, node: Node, nodeOffset: number): number {
  const r = document.createRange();
  r.setStart(el, 0);
  try { r.setEnd(node, nodeOffset); } catch { return 0; }
  return fragTextLen(r.cloneContents());
}
function cellPointAt(el: HTMLElement, target: number): { node: Node; offset: number } {
  let acc = 0;
  let last: { node: Node; offset: number } = { node: el, offset: 0 };
  const walk = (node: Node): { node: Node; offset: number } | null => {
    for (const c of Array.from(node.childNodes)) {
      if (c.nodeType === Node.TEXT_NODE) {
        const len = (c.nodeValue ?? "").length;
        last = { node: c, offset: len };
        if (acc + len >= target) return { node: c, offset: target - acc };
        acc += len;
      } else if (c instanceof HTMLBRElement) {
        if (acc + 1 > target) { const i = Array.prototype.indexOf.call(c.parentNode!.childNodes, c); return { node: c.parentNode!, offset: i }; }
        acc += 1;
      } else {
        const hit = walk(c);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(el) ?? last;
}
// Re-select [from,to] after a mutation, falling back to the whole cell.
function restoreCellSelection(el: HTMLElement, sel: Selection, from: number, to: number): void {
  const a = cellPointAt(el, from), b = cellPointAt(el, to);
  const rr = document.createRange();
  try { rr.setStart(a.node, a.offset); rr.setEnd(b.node, b.offset); }
  catch { rr.selectNodeContents(el); }
  sel.removeAllRanges();
  sel.addRange(rr);
}

// Toggle `mark` on the selection: unmark if fully marked, else replace any same-tag wrappers with one.
// False for a collapsed or out-of-cell selection.
export function applyCellMark(el: HTMLElement, mark: Mark): boolean {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  if (range.collapsed || !el.contains(range.commonAncestorContainer)) return false;
  const selFrom = cellOffsetOf(el, range.startContainer, range.startOffset);
  const selTo = cellOffsetOf(el, range.endContainer, range.endOffset);
  try {
    const { startMarker, endMarker } = isolateRangeFromTags(el, range, mark.tags);
    const r = document.createRange();
    r.setStartAfter(startMarker);
    r.setEndBefore(endMarker);
    const fully = rangeFullyMarked(el, r, mark.tags);
    const frag = keepSources(r, () => r.extractContents());
    unwrapTags(frag, mark.tags);
    r.insertNode(fully ? frag : wrapPerLine(frag, mark.el));
    startMarker.remove();
    endMarker.remove();
  } catch {
    return false; // the range cannot be extracted cleanly
  }
  el.normalize();
  mergeAdjacent(el, mark.tags);
  mergeAdjacent(el, ["A"]); // toggling a mark off again rejoins a link it had split
  restoreCellSelection(el, sel, selFrom, selTo);
  return true;
}

// Wrap each selected line in `<a href>` if `url` passes safeHref. False otherwise.
export function applyCellLink(el: HTMLElement, url: string, safeHref: (u: string) => string | null, range?: Range): boolean {
  const href = safeHref(url.trim());
  if (!href) return false;
  const sel = window.getSelection();
  // The URL popover passes a saved range, since its input has taken focus.
  const r = range ?? (sel && sel.rangeCount ? sel.getRangeAt(0) : null);
  if (!r || r.collapsed || !el.contains(r.commonAncestorContainer)) return false;
  // Only the live-selection path has a selection to restore.
  const linkFrom = cellOffsetOf(el, r.startContainer, r.startOffset);
  const linkTo = cellOffsetOf(el, r.endContainer, r.endOffset);
  try {
    const inserted = wrapPerLine(keepSources(r, () => r.extractContents()), () => { const a = document.createElement("a"); a.setAttribute("href", href); return a; });
    r.insertNode(inserted);
  } catch {
    return false;
  }
  el.normalize();
  if (sel && !range) restoreCellSelection(el, sel, linkFrom, linkTo);
  return true;
}

// Toolbar above a selection inside `cellEl`. Buttons act on mousedown with preventDefault so the cell
// keeps focus.
export function mountCellFormatToolbar(cellEl: HTMLElement): { destroy(): void } {
  const bar = document.createElement("div");
  bar.className = "cm-lp-cell-format-bar";
  bar.setAttribute("data-testid", "cell-format-bar");
  bar.style.display = "none";
  for (const mark of CELL_MARKS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "cm-lp-cell-format-btn";
    // Same buttons as the main toolbar.
    const content = formatButtonContent({ id: mark.id, symbol: mark.label });
    if (typeof content === "string") b.textContent = content;
    else b.appendChild(content);
    b.setAttribute("data-testid", `cell-format-${mark.id}`);
    b.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); applyCellMark(cellEl, mark); position(); });
    bar.appendChild(b);
  }
  // The Link button saves the selection and opens a URL input.
  const linkBtn = document.createElement("button");
  linkBtn.type = "button";
  linkBtn.className = "cm-lp-cell-format-btn";
  {
    const icon = formatButtonContent({ id: "link", symbol: "Link" });
    if (typeof icon === "string") linkBtn.textContent = icon;
    else linkBtn.appendChild(icon);
  }
  linkBtn.setAttribute("data-testid", "cell-format-link");
  let savedRange: Range | null = null;
  let popover: HTMLElement | null = null;
  let dismissPopover: ((e: Event) => void) | null = null;
  const closePopover = () => {
    if (dismissPopover) { document.removeEventListener("pointerdown", dismissPopover, true); dismissPopover = null; }
    popover?.remove();
    popover = null;
    savedRange = null;
  };
  linkBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !cellEl.contains(sel.anchorNode)) return;
    closePopover(); // before saving the range, since this clears savedRange
    savedRange = sel.getRangeAt(0).cloneRange();
    popover = document.createElement("div");
    popover.className = "cm-lp-cell-link-popover";
    popover.setAttribute("data-testid", "cell-link-popover");
    const input = document.createElement("input");
    input.type = "url";
    input.placeholder = "https://…";
    input.setAttribute("data-testid", "cell-link-url");
    const confirm = () => {
      if (savedRange) applyCellLink(cellEl, input.value, safeHref, savedRange);
      closePopover();
      cellEl.focus();
      position();
    };
    input.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter") { ev.preventDefault(); confirm(); }
      else if (ev.key === "Escape") { ev.preventDefault(); closePopover(); }
    });
    popover.appendChild(input);
    document.body.appendChild(popover);
    const r = savedRange.getBoundingClientRect();
    popover.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - popover.offsetWidth - 4))}px`;
    popover.style.top = `${r.bottom + 6}px`;
    input.focus();
    // pointerdown outside is more reliable than blur. It is registered a tick later so the current event does not count.
    dismissPopover = (ev: Event) => { if (popover && !popover.contains(ev.target as Node)) closePopover(); };
    setTimeout(() => { if (dismissPopover) document.addEventListener("pointerdown", dismissPopover, true); }, 0);
  });
  bar.appendChild(linkBtn);
  document.body.appendChild(bar);

  const position = () => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !cellEl.contains(sel.anchorNode)) { bar.style.display = "none"; return; }
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) { bar.style.display = "none"; return; }
    bar.style.display = "flex";
    const bw = bar.offsetWidth, bh = bar.offsetHeight;
    let left = rect.left + rect.width / 2 - bw / 2;
    left = Math.max(4, Math.min(left, window.innerWidth - bw - 4));
    let top = rect.top - bh - 6;
    if (top < 4) top = rect.bottom + 6; // flip below if it would clip the top
    bar.style.left = `${left}px`;
    bar.style.top = `${top}px`;
  };
  const onSel = () => position();
  document.addEventListener("selectionchange", onSel);
  window.addEventListener("scroll", onSel, true);
  window.addEventListener("resize", onSel);
  return {
    destroy() {
      document.removeEventListener("selectionchange", onSel);
      window.removeEventListener("scroll", onSel, true);
      window.removeEventListener("resize", onSel);
      closePopover();
      bar.remove();
    },
  };
}
