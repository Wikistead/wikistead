// Cell text DOM helpers shared by read render and cell editor. Cells hold inline text built from text
// nodes, <br> and allowlisted marks. innerHTML is never touched (no XSS).

import type { MdInlineSource } from "@wikistead/macro-render";
import { renderCellMarkdownToDom } from "./md-render";

// Newlines become <br>.
export function setCellText(el: HTMLElement, text: string): void {
  el.textContent = "";
  text.split("\n").forEach((part, i) => {
    if (i > 0) el.appendChild(document.createElement("br"));
    if (part) el.appendChild(document.createTextNode(part));
  });
}

// The source each rendered element came from, so reading the cell back loses nothing. It is kept here
// and not in an attribute, because pasted or dropped markup could forge an attribute.
interface CellSource extends MdInlineSource {
  editable: boolean; // the content can be typed into; anything else is kept or deleted whole
  inner: string; // the content as rendered, to tell whether it changed
}
const sources = new WeakMap<HTMLElement, CellSource>();
// Everything not listed here is an atom, including whatever the renderer learns to draw later.
const EDITABLE_ROLES = new Set<string>(["em", "strong", "s", "mark", "link", "inlineCode"]);

// The text of a cell. `editing` locks the atoms, so the caret steps over them, and keeps backslashes.
export function renderCellFragment(text: string, editing = false): DocumentFragment {
  const drawn: HTMLElement[] = [];
  const frag = renderCellMarkdownToDom(text, (el, source, role, data) => {
    // A blocked link has no visible destination, so it is an atom too.
    const editable = EDITABLE_ROLES.has(role) && !(role === "link" && !data?.href);
    if (editing && !editable) el.setAttribute("contenteditable", "false");
    sources.set(el, { ...source, editable, inner: "" });
    drawn.push(el);
  }, editing);
  // Children first, since a parent's content includes their source.
  for (const el of drawn.reverse()) sources.get(el)!.inner = cellElToText(el);
  if (editing) {
    // With an atom at the edge of a line, Home and End would leave the line. A break at the end of the
    // cell also needs a place for the caret. stripZeroWidth cleans up.
    const breaks = Array.from(frag.childNodes).filter((n) => n.nodeName === "BR") as HTMLBRElement[];
    if (atomAtEdge(frag.firstChild, "firstChild")) frag.prepend(ZWSP);
    for (const br of breaks) {
      if (atomAtEdge(br.previousSibling, "lastChild")) br.before(ZWSP);
      if (!br.nextSibling || atomAtEdge(br.nextSibling, "firstChild")) br.after(ZWSP);
    }
    if (atomAtEdge(frag.lastChild, "lastChild")) frag.append(ZWSP);
  }
  return frag;
}

// Runs a Range operation that clones elements (cloneContents, extractContents) and gives each clone the
// source of its original. A clone without it would be written back without a link's title or a mention's target.
export function keepSources(range: Range, clone: () => DocumentFragment): DocumentFragment {
  const root = range.commonAncestorContainer;
  const originals = root instanceof Element ? Array.from(root.querySelectorAll<HTMLElement>("*")).filter((n) => range.intersectsNode(n)) : [];
  const frag = clone();
  frag.querySelectorAll<HTMLElement>("*").forEach((el, i) => {
    const source = sources.get(originals[i]!);
    if (source) sources.set(el, source);
  });
  return frag;
}

// Whether two links beside each other are the halves of one that was split.
export function sameLink(a: HTMLElement, b: HTMLElement): boolean {
  const close = sources.get(a)?.close;
  return !!close && a.tagName === "A" && b.tagName === "A" && sources.get(b)?.close === close;
}

// The selection inside `el` as Markdown and as HTML, or null when nothing in it is selected.
export function copyCellSelection(el: HTMLElement): { markdown: string; html: string } | null {
  const sel = window.getSelection();
  const range = sel?.rangeCount ? sel.getRangeAt(0) : null;
  if (!range || range.collapsed || !el.contains(range.commonAncestorContainer)) return null;
  const box = document.createElement("div");
  box.append(keepSources(range, () => range.cloneContents()));
  return { markdown: stripZeroWidth(cellElToText(box)), html: stripZeroWidth(box.innerHTML) };
}

const ZWSP = "\u200b";
function atomAtEdge(node: Node | null, edge: "firstChild" | "lastChild"): boolean {
  for (let n = node; n; n = n[edge]) if (n instanceof HTMLElement && sources.get(n)?.editable === false) return true;
  return false;
}

// The helper space must not cost a Backspace of its own: drop it, and the browser deletes what is before it.
export function dropZeroWidthBeforeCaret(): void {
  const sel = window.getSelection();
  const node = sel?.anchorNode;
  if (!sel?.isCollapsed || !(node instanceof Text)) return;
  if (node.data[sel.anchorOffset - 1] === ZWSP) node.deleteData(sel.anchorOffset - 1, 1);
}

// Render inline Markdown with the allowlist renderer. cellElToText reads it back.
export function renderCellInline(el: HTMLElement, text: string, editing = false): void {
  el.replaceChildren(renderCellFragment(text, editing));
}

// Move edge whitespace outside the delimiter: `**one **` is not emphasis in CommonMark.
function wrapMark(inner: string, open: string, close: string): string {
  const core = inner.replace(/^[\s​]+/, "").replace(/[\s​]+$/, "");
  if (!core) return inner; // no empty mark (`****`)
  const lead = inner.slice(0, inner.length - inner.replace(/^[\s​]+/, "").length);
  const trail = inner.slice(inner.replace(/[\s​]+$/, "").length);
  return `${lead}${open}${core}${close}${trail}`;
}

// Backticks inside need a longer fence, and at an edge a space.
function codeSpan(inner: string, fence: string): string {
  if (!inner) return "";
  const runs: string[] = inner.match(/`+/g) ?? [];
  if (runs.includes(fence)) fence = "`".repeat(Math.max(...runs.map((r) => r.length)) + 1);
  const pad = /^`|`$/.test(inner) ? " " : "";
  return fence + pad + inner + pad + fence;
}

// Spaces, parentheses and angle brackets would end a bare destination early.
const linkDest = (href: string): string => (/[\s()<>]/.test(href) ? `<${href.replace(/[<>\n]/g, encodeURIComponent)}>` : href);

const WORD = /[\p{L}\p{N}]/u;

// Read a contenteditable cell back to Markdown from the DOM tree, so pasted markup can't survive.
export function cellElToText(el: HTMLElement): string {
  let out = "";
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) out += node.nodeValue ?? "";
    else if (node instanceof HTMLBRElement) out += "\n";
    else if (node instanceof HTMLElement) {
      if (node.classList.contains("cm-lp-col-resize") || node.classList.contains("cm-lp-row-resize")) continue;
      out += elementToText(node, out);
    }
  }
  return out;
}

function elementToText(node: HTMLElement, before: string): string {
  const src = sources.get(node);
  if (src && !src.editable) return src.raw;
  const inner = cellElToText(node);
  // `_` is not a delimiter next to a letter, where `*` still is.
  const intraword = src?.open.startsWith("_") && (WORD.test(before.slice(-1)) || WORD.test(node.nextSibling?.textContent?.[0] ?? ""));
  if (src && inner === src.inner && !intraword) return src.raw;
  const mark = (dflt: string): string => {
    const m = src && !intraword ? src.open : dflt;
    return wrapMark(inner, m, m);
  };
  switch (node.tagName) {
    case "STRONG": case "B": return mark("**");
    case "EM": case "I": return mark("*");
    case "S": case "DEL": case "STRIKE": return mark("~~");
    case "MARK": return mark("==");
    case "CODE": return codeSpan(inner, src?.open ?? "`");
    case "A": if (!inner) return ""; // its text was deleted
      return src ? src.open + inner + src.close : `[${inner}](${linkDest(node.getAttribute("href") ?? "")})`;
    default: return inner; // not drawn by the renderer: only its text
  }
}

// Shift+Enter, so the browser adds no <div>/<p>.
export function insertBrAtCaret(): void {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return;
  const range = sel.getRangeAt(0);
  range.deleteContents();
  const br = document.createElement("br");
  range.insertNode(br);
  const after = document.createTextNode("​"); // zero-width, so the caret can sit after a trailing <br>
  br.after(after);
  range.setStartAfter(after);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

// Plain text only, newlines as <br>.
export function insertTextAtCaret(text: string): void {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return;
  const range = sel.getRangeAt(0);
  range.deleteContents();
  const frag = document.createDocumentFragment();
  text.split(/\r?\n/).forEach((p, i) => {
    if (i > 0) frag.appendChild(document.createElement("br"));
    if (p) frag.appendChild(document.createTextNode(p));
  });
  const last = frag.lastChild;
  range.insertNode(frag);
  if (last) { range.setStartAfter(last); range.collapse(true); sel.removeAllRanges(); sel.addRange(range); }
}

// Keep insertBrAtCaret's zero-width spaces out of the source.
export function stripZeroWidth(s: string): string {
  return s.replace(/​/g, "");
}
