// Cell text DOM helpers shared by read render and cell editor. Cells hold inline text built from text
// nodes, <br> and allowlisted marks. innerHTML is never touched (no XSS).

import { renderInlineMarkdownToDom } from "./md-render";

// Newlines become <br>.
export function setCellText(el: HTMLElement, text: string): void {
  el.textContent = "";
  text.split("\n").forEach((part, i) => {
    if (i > 0) el.appendChild(document.createElement("br"));
    if (part) el.appendChild(document.createTextNode(part));
  });
}

// Render inline Markdown with the allowlist renderer. cellElToText reads it back.
export function renderCellInline(el: HTMLElement, text: string): void {
  el.textContent = "";
  text.split("\n").forEach((line, i) => {
    if (i > 0) el.appendChild(document.createElement("br"));
    el.appendChild(renderInlineMarkdownToDom(line));
  });
}

// Move edge whitespace outside the delimiter: `**one **` is not emphasis in CommonMark.
function wrapMark(inner: string, open: string, close: string): string {
  const core = inner.replace(/^[\s​]+/, "").replace(/[\s​]+$/, "");
  if (!core) return inner; // no empty mark (`****`)
  const lead = inner.slice(0, inner.length - inner.replace(/^[\s​]+/, "").length);
  const trail = inner.slice(inner.replace(/[\s​]+$/, "").length);
  return `${lead}${open}${core}${close}${trail}`;
}

// Read a contenteditable cell back to Markdown from the DOM tree, so pasted markup can't survive.
export function cellElToText(el: HTMLElement): string {
  let out = "";
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) out += node.nodeValue ?? "";
    else if (node instanceof HTMLBRElement) out += "\n";
    else if (node instanceof HTMLElement) {
      if (node.classList.contains("cm-lp-col-resize") || node.classList.contains("cm-lp-row-resize")) continue;
      // Unknown elements contribute only text.
      const inner = cellElToText(node);
      switch (node.tagName) {
        case "STRONG": case "B": out += wrapMark(inner, "**", "**"); break;
        case "EM": case "I": out += wrapMark(inner, "*", "*"); break;
        case "S": case "DEL": case "STRIKE": out += wrapMark(inner, "~~", "~~"); break;
        case "CODE": out += `\`${inner}\``; break; // code spans are verbatim
        case "A": out += `[${inner}](${(node as HTMLAnchorElement).getAttribute("href") ?? ""})`; break;
        default: out += inner;
      }
    }
  }
  return out;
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
