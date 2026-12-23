import { Prec, type Extension, type Line } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { markdownKeymap } from "@codemirror/lang-markdown";
import { Vim } from "@replit/codemirror-vim";

// List editing: Tab / Shift-Tab indent and outdent items, Enter continues the marker, Backspace
// removes it. Outside a list, Tab falls through.

const LIST_RE = /^(\s*)(?:[-*+]|\d+[.)])\s/; // a bullet (-, *, +) or ordered (1. / 1)) marker
// A child must be indented past the parent's content column (CommonMark), so indent by the item's own
// marker width: 2 for `- `, 3 for `1. `.
const MARKER_W = /^\s*((?:[-*+]|\d+[.)]))(\s+)/;
const markerIndentWidth = (text: string): number => { const m = MARKER_W.exec(text); return m ? m[1].length + m[2].length : 2; };

// Each line touched by the selection, once, in order.
function selectedLines(view: EditorView): Line[] {
  const seen = new Set<number>();
  const out: Line[] = [];
  for (const r of view.state.selection.ranges) {
    let pos = r.from;
    for (;;) {
      const line = view.state.doc.lineAt(pos);
      if (!seen.has(line.number)) { seen.add(line.number); out.push(line); }
      if (line.to >= r.to) break;
      pos = line.to + 1;
    }
  }
  return out;
}

const isListLine = (text: string): boolean => LIST_RE.test(text);

// false (default Tab) when no selected line is a list item.
export const indentList = (view: EditorView): boolean => {
  const lines = selectedLines(view).filter((l) => isListLine(l.text));
  if (!lines.length) return false;
  view.dispatch(view.state.update({
    changes: lines.map((l) => ({ from: l.from, insert: " ".repeat(markerIndentWidth(l.text)) })),
    userEvent: "input.indent",
  }));
  return true;
};

// false when no line can be outdented.
export const outdentList = (view: EditorView): boolean => {
  const changes: { from: number; to: number }[] = [];
  let sawList = false;
  for (const l of selectedLines(view)) {
    if (!isListLine(l.text)) continue;
    sawList = true;
    // Remove up to one marker width of leading spaces.
    const lead = new RegExp(`^ {1,${markerIndentWidth(l.text)}}`).exec(l.text);
    if (lead) changes.push({ from: l.from, to: l.from + lead[0].length });
  }
  if (!sawList) return false; // not in a list → let the default Shift-Tab run
  if (!changes.length) return true; // already at the top level. Consume the key so focus does not move.
  view.dispatch(view.state.update({ changes, userEvent: "delete.dedent" }));
  return true;
};

// Vim `o`/`O` continue the list marker. A CM keymap cannot intercept vim normal keys and mapping `o`
// to `A<CR>` skips markdownKeymap's continuation, so this is a vim action. A plain `function` so `this`
// is vim's actions object. Registered once: vim maps are global and HMR may re-run this module.
const MARKER_RE = /^(\s*)([-*+]|\d+)([.)]?)(\s+)/; // indent, bullet-or-number, ordered-delim, trailing ws
function continuedMarker(lineText: string, forward: boolean): string | null {
  const m = MARKER_RE.exec(lineText);
  if (!m) return null;
  const [, indent, token, delim, ws] = m;
  // A task item continues with an unchecked `[ ] ` box, as Enter does.
  const task = /^\[[ xX]\]\s/.test(lineText.slice(m[0].length)) ? "[ ] " : "";
  if (/^\d+$/.test(token!)) {
    const n = parseInt(token!, 10);
    return `${indent}${forward ? n + 1 : Math.max(1, n)}${delim}${ws}${task}`; // ordered: next number (o) / same (O)
  }
  return `${indent}${token}${delim}${ws}${task}`; // bullet: repeat
}
let vimListMapped = false;
function ensureVimListMappings(): void {
  if (vimListMapped) return;
  vimListMapped = true;
  const openList = function (this: { enterInsertMode: (cm: unknown, a: unknown, v: unknown) => void }, cm: any, actionArgs: { after?: boolean }, vim: unknown): void {
    const forward = actionArgs?.after !== false; // `o` (after=true) below, `O` (after=false) above
    const cur = cm.getCursor();
    const lineText: string = cm.getLine(cur.line) ?? "";
    const marker = continuedMarker(lineText, forward);
    if (marker == null) {
      // Not a list line: plain open.
      const at = forward ? { line: cur.line, ch: lineText.length } : { line: cur.line, ch: 0 };
      cm.replaceRange(forward ? "\n" : "\n", at);
      cm.setCursor(forward ? { line: cur.line + 1, ch: 0 } : { line: cur.line, ch: 0 });
      this.enterInsertMode(cm, { repeat: 1 }, vim);
      return;
    }
    if (forward) {
      cm.replaceRange("\n" + marker, { line: cur.line, ch: lineText.length });
      cm.setCursor({ line: cur.line + 1, ch: marker.length });
    } else {
      cm.replaceRange(marker + "\n", { line: cur.line, ch: 0 });
      cm.setCursor({ line: cur.line, ch: marker.length });
    }
    this.enterInsertMode(cm, { repeat: 1 }, vim);
  };
  Vim.defineAction("continueListBelow", function (this: any, cm: any, a: any, v: any) { openList.call(this, cm, { after: true }, v); });
  Vim.defineAction("continueListAbove", function (this: any, cm: any, a: any, v: any) { openList.call(this, cm, { after: false }, v); });
  Vim.mapCommand("o", "action", "continueListBelow", {}, { context: "normal" });
  Vim.mapCommand("O", "action", "continueListAbove", {}, { context: "normal" });
}

export const listEditing: Extension = (() => {
  ensureVimListMappings();
  return [
    // Prec.highest, or Tab moves browser focus. These return false off list lines, so other highest-prec
    // Tab handlers (the slash palette) still run.
    Prec.highest(keymap.of([
      { key: "Tab", run: indentList },
      { key: "Shift-Tab", run: outdentList },
    ])),
    // High precedence to beat minimalSetup's newline.
    Prec.high(keymap.of(markdownKeymap)),
  ];
})();
