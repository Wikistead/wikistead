import { StateField, StateEffect, Prec, EditorSelection, type EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { currentMacroTheme } from "../macros/theme";
import type { InnerEditHost, MacroTier, MacroLevel, MacroSource } from "../macros/registry";
import { asMacroSource } from "../macros/registry";
import { tableBlockAt, macroFenceAt } from "../macros/fence";
import { Vim, getCM } from "@replit/codemirror-vim";

// Inline rich-edit state for macros and the Esc key that leaves it.

// The block in inline edit mode. Cleared when the caret leaves. For fence macros `raw` means raw
// source (Ctrl+Enter), as opposed to the rich UI (✎).
export const setMacroRenderActive = StateEffect.define<{ from: number; to: number; raw?: boolean } | null>();
export const macroRenderActiveField = StateField.define<{ from: number; to: number; raw?: boolean } | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setMacroRenderActive)) return e.value;
    if (!value) return null;
    let v = value;
    if (tr.docChanged) v = { from: tr.changes.mapPos(v.from, 1), to: tr.changes.mapPos(v.to, -1), raw: value.raw };
    if (tr.selection) {
      const h = tr.newSelection.main.head;
      if (h < v.from || h > v.to) return null;
    }
    return v;
  },
});

// Selected macro inside an atomic container (columns/tabs), which the caret cannot enter. `nested` is
// its range, `anchor` an offset inside used to re-resolve it, `container` the widget's range.
export type NestedSelection = { nested: { from: number; to: number }; anchor: number; container: { from: number; to: number } };
const mapNested = (v: NestedSelection, tr: { changes: import("@codemirror/state").ChangeDesc }): NestedSelection => ({
  nested: { from: tr.changes.mapPos(v.nested.from, 1), to: tr.changes.mapPos(v.nested.to, -1) },
  anchor: tr.changes.mapPos(v.anchor, 1),
  container: { from: tr.changes.mapPos(v.container.from, 1), to: tr.changes.mapPos(v.container.to, -1) },
});
export const setNestedSelection = StateEffect.define<NestedSelection | null>();
export const nestedSelectionField = StateField.define<NestedSelection | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setNestedSelection)) return e.value;
    if (!value) return null;
    let v = value;
    if (tr.docChanged) v = mapNested(v, tr);
    if (tr.selection) {
      const h = tr.newSelection.main.head;
      if (h < v.container.from || h > v.container.to) return null;
    }
    return v;
  },
});

// Nested macro showing its edit UI, separate from macroRenderActiveField.
export const setNestedEditActive = StateEffect.define<NestedSelection | null>();
export const nestedEditActiveField = StateField.define<NestedSelection | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setNestedEditActive)) return e.value;
    if (!value) return null;
    let v = value;
    if (tr.docChanged) v = mapNested(v, tr);
    if (tr.selection) {
      // Clear only when the head moved: the resize observer re-asserts the selection as the island grows,
      // and the outer caret may already be outside the container.
      const h = tr.newSelection.main.head;
      if (h !== tr.startState.selection.main.head && (h < v.container.from || h > v.container.to)) return null;
    }
    return v;
  },
});

// Layout slot (column or tab body, 0-based `index`) being edited by an island editor, which commits by
// replacing the slot's body. `caretAnchor` is the macro the opening click landed on.
export type SlotEdit = { container: { from: number; to: number }; index: number; caretAnchor?: number | null };
export const setSlotEditActive = StateEffect.define<SlotEdit | null>();
export const slotEditField = StateField.define<SlotEdit | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setSlotEditActive)) return e.value;
    if (!value) return null;
    let v = value;
    if (tr.docChanged) v = { ...v, container: { from: tr.changes.mapPos(v.container.from, 1), to: tr.changes.mapPos(v.container.to, -1) }, caretAnchor: v.caretAnchor != null ? tr.changes.mapPos(v.caretAnchor) : v.caretAnchor };
    if (tr.selection) {
      // Clear only when the head moved (see nestedEditActiveField).
      const h = tr.newSelection.main.head;
      if (h !== tr.startState.selection.main.head && (h < v.container.from || h > v.container.to)) return null;
    }
    return v;
  },
});

// Esc leaves inline edit mode, as the Done button does.
const escExit = Prec.high(
  EditorView.domEventHandlers({
    keydown(e, view) {
      if (e.key === "Escape" && !view.state.readOnly) {
        if (view.state.field(slotEditField)) { // innermost first
          view.dispatch({ effects: setSlotEditActive.of(null) });
          view.focus();
          return true;
        }
        if (view.state.field(nestedEditActiveField)) {
          view.dispatch({ effects: setNestedEditActive.of(null) });
          return true;
        }
        const active = view.state.field(macroRenderActiveField);
        if (active) {
          // Forward to vim too, so one press also leaves insert mode.
          const cm = getCM(view);
          if (cm?.state.vim) { try { Vim.handleKey(cm, "<Esc>", "mapping"); } catch { /* vim unavailable */ } }
          // A pipe table shows raw while the caret is inside, so move past it. A fence moves to its opening line.
          const isTable = !!tableBlockAt(view.state, active.from);
          const exitTo = isTable
            ? Math.min(active.to + 1, view.state.doc.length)
            : macroFenceAt(view.state, active.from)
              ? active.from
              : null;
          view.dispatch({
            effects: setMacroRenderActive.of(null),
            ...(exitTo != null ? { selection: EditorSelection.cursor(exitTo) } : {}),
          });
          return true;
        }
      }
      return false;
    },
  }),
);

export const macroEdit: Extension = [macroRenderActiveField, nestedSelectionField, nestedEditActiveField, slotEditField, escExit];

// Offset of the block being edited inline, published on awareness (`macroEdit`) so peers show a chip.
// The innermost island wins, so specific fields are checked first.
export function islandEditAnchor(state: EditorState): string | null {
  const slot = state.field(slotEditField, false);
  if (slot) return String(slot.container.from);
  const nested = state.field(nestedEditActiveField, false);
  if (nested) return String(nested.anchor);
  const active = state.field(macroRenderActiveField, false);
  if (active) return String(active.from);
  return null;
}

// Writes `source` at the lowest tier level that can represent it, the most portable form. `cap` is the
// highest allowed level (unused so far). If nothing fits below it, write at the cap.
export function applyTier(tier: MacroTier, source: MacroSource, cap?: MacroLevel): MacroSource {
  const levels = tier.levels;
  const capIdx = cap ? Math.max(0, levels.findIndex((l) => l.id === cap.id)) : levels.length - 1;
  for (let i = 0; i <= capIdx; i++) {
    if (tier.canRepresentAt(source, levels[i]!)) return tier.toLevel(source, levels[i]!);
  }
  return tier.toLevel(source, levels[capIdx]!);
}

// Smallest edit from `old` to `next` (common prefix/suffix trimmed, UTF-16 units). Rich editors hand
// over the whole block, and replacing it all would overwrite a peer's concurrent edit.
export function minimalChange(old: string, next: string, base: number): { from: number; to: number; insert: string } {
  const oldLen = old.length, nextLen = next.length;
  let p = 0;
  const maxP = Math.min(oldLen, nextLen);
  while (p < maxP && old.charCodeAt(p) === next.charCodeAt(p)) p++;
  let s = 0;
  const maxS = Math.min(oldLen - p, nextLen - p); // suffix must not overlap the prefix
  while (s < maxS && old.charCodeAt(oldLen - 1 - s) === next.charCodeAt(nextLen - 1 - s)) s++;
  return { from: base + p, to: base + oldLen - s, insert: next.slice(p, nextLen - s) };
}

// InnerEditHost for [from, to]: the editor commits via replaceSource and leaves via exit(), never
// touching the view or Yjs. The widget is recreated after each commit, so the range stays current.
export function makeInnerEditHost(
  view: EditorView,
  from: number,
  to: number,
  tier?: MacroTier,
  levelCap?: MacroLevel,
): InnerEditHost {
  return {
    theme: currentMacroTheme(),
    getSource: () => asMacroSource(view.state.doc.sliceString(from, Math.min(to, view.state.doc.length))),
    replaceSource: (next: MacroSource) => {
      const leveled = tier ? applyTier(tier, next, levelCap) : next;
      // Minimal diff: a peer may be editing another cell of this block.
      const clampedTo = Math.min(to, view.state.doc.length);
      const cur = view.state.doc.sliceString(from, clampedTo);
      const ch = minimalChange(cur, leveled, from);
      view.dispatch({ changes: ch, effects: setMacroRenderActive.of({ from, to: from + leveled.length }) });
      view.focus();
    },
    exit: () => {
      view.dispatch({ effects: setMacroRenderActive.of(null) });
      view.focus();
    },
    // CM does not reclaim focus from a contenteditable inside an atomic widget. end() hands it back.
    beginTextEdit: (target: HTMLElement) => {
      target.focus();
      return { end: () => view.focus() };
    },
  };
}
