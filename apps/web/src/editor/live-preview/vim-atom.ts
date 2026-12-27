import { Vim, getCM } from "@replit/codemirror-vim";
import { ySyncFacet } from "y-codemirror.next";
import { EditorState, EditorSelection, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { livePreview, displayMode, nestedDeleteChange, enterMacroCommand, atomSelectableSelectedAt, isInlineAtom, wholeBlockForLineOp } from "./decorations";
import { nestedSelectionField, setNestedSelection, macroRenderActiveField } from "./macro-edit";

// dd on a macro atom deletes the whole source. Vim.mapCommand cannot override dd, so this filter
// widens vim's linewise delete at a block's first line to the whole block. Only a single pure deletion
// at a block start is touched. yy changes nothing, so atomYank handles it.

export const atomDelete: Extension = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged) return tr;
  // Only what the author deletes here. A change from the shared page (another person's, or an undo) must
  // stay as it is: a replacement loses its mark, so it would be deleted from the page a second time.
  // Such a change is already in the Y.Text, while one made here is not yet.
  const page = (tr.startState.facet(ySyncFacet) as { ytext?: { length: number } } | undefined)?.ytext;
  if ((page && page.length !== tr.startState.doc.length) || tr.isUserEvent("undo") || tr.isUserEvent("redo")) return tr;
  let del: { fromA: number; toA: number } | null = null;
  let other = false;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    if (inserted.length === 0 && !del) del = { fromA, toA };
    else other = true;
  });
  if (!del || other) return tr;
  const d = del as { fromA: number; toA: number };
  const blocks = tr.startState.field(livePreview, false)?.blocks;
  if (!blocks?.length) return tr;
  const doc = tr.startState.doc;
  for (const b of blocks) {
    const firstLine = doc.lineAt(b.from);
    if (d.fromA === b.from && d.toA >= firstLine.to && d.toA <= b.to + 1) {
      const end = Math.min(b.to + 1, doc.length);
      // Best effort: vim sets the register after this filter, and atomYank writes it authoritatively.
      try { Vim.getRegisterController().getRegister().setText(doc.sliceString(b.from, end), true); } catch { /* register unavailable */ }
      return { changes: { from: b.from, to: end }, selection: EditorSelection.cursor(Math.min(b.from, end)) };
    }
  }
  return tr;
});

// Matched by full range: entering an atom from below leaves the caret on its last line.
export function atomBlockAtCaret(
  blocks: ReadonlyArray<{ from: number; to: number }> | undefined,
  caret: number,
): { from: number; to: number } | null {
  return blocks?.find((bl) => caret >= bl.from && caret <= bl.to) ?? null;
}

// `o`/`O` on an atom open a line after / before the whole atom. Returns the insert offset and caret.
export function atomOpenLineTarget(
  atom: { from: number; to: number },
  open: "o" | "O",
  lineAt: (pos: number) => { from: number; to: number },
): { insertAt: number; caret: number } {
  if (open === "o") {
    const at = lineAt(atom.to).to;
    return { insertAt: at, caret: at + 1 };
  }
  const at = lineAt(atom.from).from;
  return { insertAt: at, caret: at };
}

// The atom under a plain (uncounted, default-register) chord whose first key set vim's `operator`.
function atomChordTarget(view: EditorView, operator: "yank" | "delete"): { from: number; to: number } | null {
  const cm = getCM(view);
  const vim = cm?.state.vim;
  if (!vim || vim.insertMode || vim.visualMode) return null;
  const is = vim.inputState;
  if (!is || is.operator !== operator) return null; // not the 2nd key of a bare yy/dd
  if (is.registerName) return null; // "ayy / "add → named register, let vim handle
  const doc = view.state.doc;
  const blocks = view.state.field(livePreview, false)?.blocks;
  const head = view.state.selection.main.head;
  // A revealed macro is not in `blocks`. On its fence or table header the line op still takes the block.
  const b = atomBlockAtCaret(blocks, head) ?? wholeBlockForLineOp(view.state, head);
  if (!b) return null; // caret not inside any atom → normal yy/dd (counts on normal lines untouched)
  // Counts are ignored on an atom: 3dd would cut the source mid-block.
  return { from: b.from, to: Math.min(b.to + 1, doc.length) };
}

// Character edits do nothing on a collapsed atom: the characters are hidden source.
const ATOM_INERT_KEYS = new Set(["x", "X", "Delete", "s", "S", "r", "~", "J", "D", "C"]);

// The collapsed atom under the caret, in normal mode with only a count buffered (so `gJ`, `dn` and
// `"ax` keep vim's meaning).
function plainNormalOnAtom(view: EditorView): { from: number; to: number } | null {
  const vim = getCM(view)?.state.vim;
  if (!vim || vim.insertMode || vim.visualMode) return null;
  const is = vim.inputState;
  if (is && (is.operator || (is.keyBuffer && is.keyBuffer.some((k: string) => !/^[0-9]$/.test(k))))) return null;
  const head = view.state.selection.main;
  if (!head.empty) return null;
  const blocks = view.state.field(livePreview, false)?.blocks;
  const b = atomBlockAtCaret(blocks, head.head);
  if (!b || isInlineAtom(view.state.doc, b)) return null;
  return b;
}

// `p`/`P` on a block paste after / before the whole block: move to its edge line and let vim paste, so
// counts, registers and dot-repeat keep working. Returns true to swallow the key.
function pasteOnBlock(view: EditorView, key: "p" | "P"): boolean {
  const vim = getCM(view)?.state.vim;
  if (!vim || vim.insertMode || vim.visualMode) return false;
  const is = vim.inputState;
  if (is?.operator) return false;
  const sel = view.state.selection.main;
  if (!sel.empty) return false;
  const collapsed = atomBlockAtCaret(view.state.field(livePreview, false)?.blocks, sel.head);
  const atom = collapsed && !isInlineAtom(view.state.doc, collapsed) ? collapsed : null;
  const block = atom ?? wholeBlockForLineOp(view.state, sel.head);
  if (!block) return false;
  let linewise = false;
  try { linewise = !!Vim.getRegisterController().getRegister(is?.registerName || '"')?.linewise; } catch { return false; }
  if (!linewise) return !!atom;
  const doc = view.state.doc;
  const at = key === "p" ? doc.lineAt(block.to).from : doc.lineAt(block.from).from;
  if (at !== sel.head) view.dispatch({ selection: EditorSelection.cursor(at) });
  return false;
}

// Block-atom vim commands as a capture-phase keydown on contentDOM: codemirror-vim consumes keys
// before any CM keymap runs.
export const atomYank: Extension = ViewPlugin.define((view) => {
  let swallowNextOnAtom = false; // `r` on an atom also swallows the replacement character
  const onKeydown = (e: KeyboardEvent) => {
    // Keys from a nested editor or table cell belong to it. Handling them here would rewrite the outer doc
    // mid-keystroke.
    const src = e.target as HTMLElement | null;
    if (src && src !== view.contentDOM) return;
    // vim consumes Ctrl+Enter before the CM keymap.
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && getCM(view)?.state.vim && !view.state.readOnly) {
      if (enterMacroCommand(view)) { e.preventDefault(); e.stopImmediatePropagation(); }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const cm = getCM(view);
    // The replacement char of `r` on an atom is swallowed too.
    if (swallowNextOnAtom) {
      swallowNextOnAtom = false;
      if (e.key.length === 1 || e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); return; }
    }
    const restAtom = plainNormalOnAtom(view);
    if (restAtom) {
      // e.g. `x` would delete the first `:` of `:::table`.
      if (ATOM_INERT_KEYS.has(e.key)) {
        if (e.key === "r") swallowNextOnAtom = true;
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      // `n`/`N` from an atom holding a match would find it again, so search from the atom's far side.
      if (e.key === "n" || e.key === "N") {
        const reversed = !!cm?.state.vim?.searchState_?.isReversed?.();
        const forward = (e.key === "n") !== reversed;
        // The end is the target here, because vim skips a match at the caret.
        const edge = forward ? restAtom.to : restAtom.from;
        view.dispatch({ selection: EditorSelection.cursor(edge) });
        // No match: go back to the atom. setTimeout, since a microtask would run before vim has searched.
        setTimeout(() => {
          if (view.state.selection.main.empty && view.state.selection.main.head === edge && edge !== restAtom.from) {
            view.dispatch({ selection: EditorSelection.cursor(restAtom.from) });
          }
        }, 0);
        return; // vim runs its own n/N from the edge
      }
    }
    if ((e.key === "p" || e.key === "P") && pasteOnBlock(view, e.key)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (e.key === "y") {
      const t = atomChordTarget(view, "yank");
      if (!t) return; // first y, or not an atom
      const src = view.state.doc.sliceString(t.from, t.to);
      try { Vim.getRegisterController().getRegister().setText(src, true); } catch { /* register unavailable */ }
      Vim.handleKey(cm!, "<Esc>", "mapping"); // cancel the pending yank operator
      e.preventDefault();
      e.stopImmediatePropagation(); // otherwise vim yanks one line over our register
    } else if (e.key === "d") {
      // With a nested macro selected, `dd` removes only that macro.
      const vimD = cm?.state.vim;
      const isD = vimD?.inputState;
      const nsel = view.state.field(nestedSelectionField, false);
      if (nsel && vimD && !vimD.insertMode && !vimD.visualMode && isD?.operator === "delete" && !isD.registerName) {
        const ch = nestedDeleteChange(view.state, nsel.anchor);
        if (ch) {
          const src = view.state.doc.sliceString(ch.from, ch.to);
          const newLen = view.state.doc.length - (ch.to - ch.from);
          view.dispatch({ changes: ch, effects: setNestedSelection.of(null), selection: EditorSelection.cursor(Math.min(ch.from, newLen)) });
          try { Vim.getRegisterController().getRegister().setText(src, true); } catch { /* register unavailable */ }
          Vim.handleKey(cm!, "<Esc>", "mapping");
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }
      }
      const t = atomChordTarget(view, "delete");
      if (!t) return; // first d, or not an atom
      const src = view.state.doc.sliceString(t.from, t.to);
      const newLen = view.state.doc.length - (t.to - t.from);
      // Swallow the key: vim would overwrite the register with one line.
      view.dispatch({ changes: { from: t.from, to: t.to }, selection: EditorSelection.cursor(Math.min(t.from, newLen)) });
      try { Vim.getRegisterController().getRegister().setText(src, true); } catch { /* register unavailable */ }
      Vim.handleKey(cm!, "<Esc>", "mapping"); // cancel the pending delete operator
      e.preventDefault();
      e.stopImmediatePropagation();
    } else if (e.key === "j" || e.key === "k") {
      // atomicRanges skips chain across touching atoms, so one `j` would jump the whole run. Step one atom
      // per press instead. Atoms separated by a plain line keep vim's default.
      const vim = cm?.state.vim;
      if (!vim || vim.insertMode) return;
      if (vim.visualBlock) return; // rectangle semantics: leave to vim
      const is = vim.inputState;
      if (is && (is.operator || is.registerName || (is.prefixRepeat && is.prefixRepeat.length))) return; // dj/3j/"aj
      const lp = view.state.field(livePreview, false);
      const blocks = lp?.blocks;
      if (!blocks?.length) return;
      const doc = view.state.doc;
      const sel = view.state.selection.main;
      const dir = e.key === "j" ? 1 : -1;
      const blockAt = (pos: number) => blocks.find((b) => pos >= b.from && pos <= b.to) ?? null;
      const cur = blockAt(sel.head);
      // The line j/k would step onto. From an atom that is the line beyond the whole atom.
      const edgeLineNum = cur
        ? (dir > 0 ? doc.lineAt(cur.to).number + 1 : doc.lineAt(cur.from).number - 1)
        : doc.lineAt(sel.head).number + dir;
      if (edgeLineNum < 1 || edgeLineNum > doc.lines) return;
      const entered = blockAt(doc.line(edgeLineNum).from);
      if (!entered) return;
      const touches = blocks.some((x) => {
        if (x === entered) return false;
        return doc.lineAt(entered.to).number + 1 === doc.lineAt(x.from).number
          || doc.lineAt(x.to).number + 1 === doc.lineAt(entered.from).number;
      });
      if (!touches && !cur) return;
      if (!touches && cur) return;
      // By visual mode, because right after `v` the selection is still empty.
      const caretPos = dir > 0 ? entered.from : doc.lineAt(entered.to).from;
      view.dispatch({
        selection: vim.visualMode
          ? EditorSelection.range(sel.anchor, caretPos)
          : EditorSelection.cursor(caretPos),
        scrollIntoView: true,
      });
      e.preventDefault();
      e.stopImmediatePropagation();
    } else if (e.key === "o" || e.key === "O") {
      // Plain o/O on an atom. Vim's own would open inside a multi-line macro.
      const vim = cm?.state.vim;
      if (!vim || vim.insertMode || vim.visualMode) return;
      const is = vim.inputState;
      if (is && (is.operator || is.registerName || (is.prefixRepeat && is.prefixRepeat.length))) return;
      const b = atomBlockAtCaret(view.state.field(livePreview, false)?.blocks, view.state.selection.main.head);
      if (!b) return;
      const doc = view.state.doc;
      const { insertAt, caret } = atomOpenLineTarget({ from: b.from, to: b.to }, e.key as "o" | "O", (p) => doc.lineAt(p));
      view.dispatch({ changes: { from: insertAt, insert: "\n" }, selection: EditorSelection.cursor(caret) });
      Vim.handleKey(cm!, "i", "mapping"); // insert mode on the new line
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  };
  view.contentDOM.addEventListener("keydown", onKeydown, true); // capture: before vim's handler
  return { destroy() { view.contentDOM.removeEventListener("keydown", onKeydown, true); } };
});

// Hides vim's block cursor on a selected atomSelectable atom (embed-page). editorAttributes, because
// the focus rebuild drops classList toggles.
const atomSelHideFatCursor: Extension = EditorView.editorAttributes.of((view): Record<string, string> | null => {
  const vim = getCM(view)?.state.vim;
  if (!vim || vim.insertMode) return null;
  const s = view.state.selection.main;
  if (!s.empty) return null;
  if (view.state.facet(displayMode) === "source") return null;
  const lp = view.state.field(livePreview, false);
  if (!lp || !lp.blocks.some((b) => s.head >= b.from && s.head < b.to)) return null;
  return atomSelectableSelectedAt(view.state, s.head) ? { class: "cm-atomsel-hide-fatcursor" } : null;
});

// Blank the block cursor on atoms and fence lines, never in Source. Via editorAttributes: an island can
// mount without a transaction and CM rewrites view.dom's className on focus.
function blankFatCursorAt(view: EditorView): boolean {
  const state = view.state;
  const mode = state.facet(displayMode);
  if (mode === "source") return false;
  const vim = getCM(view)?.state.vim;
  if (!vim || vim.insertMode) return false;
  const head = state.selection.main.head;
  const lp = state.field(livePreview, false);
  let onBlockAtom = false;
  if (lp) {
    for (const b of lp.blocks) if (head >= b.from && head < b.to && !isInlineAtom(state.doc, b)) { onBlockAtom = true; break; }
    // An open rich editor can leave the caret on the atom.
    if (!onBlockAtom) {
      const active = state.field(macroRenderActiveField, false);
      if (active && head >= active.from && head <= active.to) onBlockAtom = true;
    }
  }
  // Fence lines are macro syntax, rendered or revealed.
  const onFenceLine = /^\s*(?::{3,}|`{3,})/.test(state.doc.lineAt(head).text);
  return onBlockAtom || onFenceLine;
}
export const vimWysiwygCaretGuard: Extension = [atomSelHideFatCursor, EditorView.editorAttributes.of(
  (view): Record<string, string> | null => (blankFatCursorAt(view) ? { class: "cm-wys-blank-fatcursor" } : null),
)];
