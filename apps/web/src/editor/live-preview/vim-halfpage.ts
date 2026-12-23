import { Vim } from "@replit/codemirror-vim";
import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

// @replit/codemirror-vim's <C-d>/<C-u> wrap at the document ends. Real vim stops. Replace them with a
// clamped half-viewport jump.
function halfPageLines(view: EditorView): number {
  // Half a viewport in lines. defaultLineHeight tracks font and zoom.
  const lines = Math.floor(view.dom.clientHeight / view.defaultLineHeight / 2);
  return Math.max(1, lines);
}

function moveHalfPage(view: EditorView, dir: 1 | -1): void {
  const state = view.state;
  const head = state.selection.main.head;
  const cur = state.doc.lineAt(head);
  const target = Math.min(state.doc.lines, Math.max(1, cur.number + dir * halfPageLines(view)));
  const line = state.doc.line(target);
  // Same column, clamped to the line.
  const col = Math.min(head - cur.from, line.length);
  const pos = line.from + col;
  if (pos === head) return; // already at the end or start: no-op, as in vim
  view.dispatch({
    selection: EditorSelection.cursor(pos),
    scrollIntoView: true,
    // Not marked as a pointer event, so the scrolloff correction still applies.
    userEvent: "select",
  });
}

// The Vim singleton is global, so register once.
let registered = false;
export function registerVimHalfPage(): void {
  if (registered) return;
  registered = true;
  Vim.defineAction("wksHalfPageDown", (cm: { cm6: EditorView }) => { moveHalfPage(cm.cm6, 1); });
  Vim.defineAction("wksHalfPageUp", (cm: { cm6: EditorView }) => { moveHalfPage(cm.cm6, -1); });
  Vim.mapCommand("<C-d>", "action", "wksHalfPageDown", {}, { context: "normal" });
  Vim.mapCommand("<C-u>", "action", "wksHalfPageUp", {}, { context: "normal" });
  Vim.mapCommand("<C-d>", "action", "wksHalfPageDown", {}, { context: "visual" });
  Vim.mapCommand("<C-u>", "action", "wksHalfPageUp", {}, { context: "visual" });
}
