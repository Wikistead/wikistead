import { EditorState, Transaction, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { yCollab, ySyncFacet } from "y-codemirror.next";
import type * as Y from "yjs";

const sharedTextOf = (state: EditorState): Y.Text | undefined => (state.facet(ySyncFacet) as { ytext?: Y.Text } | undefined)?.ytext;

/**
 * True for a change that arrives from the shared text (another person's edit): the Y.Text already holds
 * it, while a change made in this editor is not in it yet. y-codemirror.next does not export the
 * annotation it puts on such changes.
 */
export function isFromSharedText(tr: Transaction): boolean {
  const shared = sharedTextOf(tr.startState);
  if (!shared || !tr.docChanged || shared.length !== tr.changes.newLength) return false;
  // Only a change that keeps the length needs the text compared.
  return tr.changes.newLength !== tr.changes.length || shared.toString() === tr.newDoc.toString();
}

/**
 * Binds an editor to a shared text. Other people's changes stay out of the undo history, as
 * @codemirror/collab does with the ones it receives: undo takes back what was typed here. The editor's own
 * history is the only one (vim's `u` uses it too), so y-codemirror.next's second one is off.
 */
export function sharedText(text: Y.Text, awareness: unknown): Extension {
  return [
    yCollab(text, awareness, { undoManager: false }),
    EditorState.transactionExtender.of((tr) => (isFromSharedText(tr) ? { annotations: Transaction.addToHistory.of(false) } : null)),
  ];
}

/**
 * Changes a shared text from outside the editor (a button beside it). It goes through the open editor when
 * there is one, so the person can undo it there. False when the editor refused it.
 */
export function changeSharedText(view: EditorView | null, text: Y.Text, change: { from: number; to?: number; insert?: string }): boolean {
  const { from, to = from, insert = "" } = change;
  if (view && sharedTextOf(view.state) === text) {
    const before = view.state.doc;
    view.dispatch({ changes: { from, to, insert } });
    return view.state.doc !== before;
  }
  text.doc!.transact(() => {
    if (to > from) text.delete(from, to - from);
    if (insert) text.insert(from, insert);
  });
  return true;
}
