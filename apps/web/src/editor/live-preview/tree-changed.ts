import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";

/**
 * Whether the parse moved on. The parser finishes long or slow documents in the background, with no doc,
 * selection or viewport change, so anything drawn from the syntax tree has to rebuild on this too.
 */
export function treeChanged(change: { startState: EditorState; state: EditorState }): boolean {
  return syntaxTree(change.startState) !== syntaxTree(change.state);
}
