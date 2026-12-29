import { ChangeSet } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { parseFrontmatterBlock } from "@wikistead/macro-render";
import { textChanges } from "./live-preview/text-merge";

/** A click in the text while it could not be edited yet: where it fell in the text shown then. */
export interface EarlyClick { readonly text: string; readonly pos: number }

export function earlyClick(view: EditorView | null, at: { x: number; y: number }): EarlyClick {
  return { text: view?.state.doc.toString() ?? "", pos: view?.posAtCoords(at, false) ?? 0 };
}

/** The same place in the text that arrived. */
export function placeOfClick(click: EarlyClick, text: string): number {
  return ChangeSet.of(textChanges(click.text, text) as { from: number; to: number; insert: string }[], click.text.length).mapPos(click.pos, 1);
}

/** Where the caret starts without a click: behind the frontmatter, which is only read at the very top. */
export function startOfText(text: string): number {
  const block = parseFrontmatterBlock(text);
  return block ? Math.min(block.to + 1, text.length) : 0;
}

/** Somebody is typing in another field, or a dialog or menu is open. */
export const focusIsTaken = (): boolean =>
  !!document.activeElement?.closest("input, textarea, select, [contenteditable=true], [role=dialog], [role=alertdialog], [role=menu]");
