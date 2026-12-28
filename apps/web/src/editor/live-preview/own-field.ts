import type { EditorView } from "@codemirror/view";

// Whether an event comes from something inside the editor that takes text itself: a table cell being
// edited, an input in a block or in the find panel, a nested editor. Its keys and clipboard are its own.
// CodeMirror leaves such events alone, but a capture listener sees them first and has to ask.
export function inOwnField(view: EditorView, target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : (target as Node | null)?.parentElement;
  const field = el?.closest('input, textarea, select, [contenteditable="true"]');
  return !!field && field !== view.contentDOM && view.dom.contains(field);
}
