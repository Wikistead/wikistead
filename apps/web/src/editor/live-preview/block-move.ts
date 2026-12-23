// CodeMirror state logic for block drag-to-reorder. A move is a single transaction. A block owns its
// trailing blank-line separator. The last block has none, so it takes its leading one.
import type { EditorState, ChangeSpec, Text } from "@codemirror/state"
import { syntaxTree } from "@codemirror/language"

export interface BlockRange { from: number; to: number } // line-aligned source offsets (no trailing \n)

// The top-level block covering `pos`, or null on a blank line. A top-level Lezer node spans a whole
// atom, so atoms stay indivisible.
export function blockRangeAt(state: EditorState, pos: number): BlockRange | null {
  const doc = state.doc
  const line = doc.lineAt(pos)
  if (line.text.trim() === "") return null
  let node = syntaxTree(state).resolveInner(line.from, 1)
  while (node.parent && node.parent.parent) node = node.parent
  const nodeFrom = node.parent ? node.from : line.from
  const nodeTo = node.parent ? node.to : line.to
  const from = doc.lineAt(Math.max(0, Math.min(nodeFrom, doc.length))).from
  const to = doc.lineAt(Math.max(from, Math.min(nodeTo > nodeFrom ? nodeTo - 1 : nodeTo, doc.length))).to
  return { from, to }
}

// First content (non-blank) line at/after line number `n` (1-based), or null.
function nextContentLineFrom(doc: Text, afterLineNo: number): number | null {
  for (let n = afterLineNo + 1; n <= doc.lines; n++) {
    if (doc.line(n).text.trim() !== "") return doc.line(n).from
  }
  return null
}
// End offset of the last content line at/before line number `n` (1-based), or null.
function prevContentLineTo(doc: Text, beforeLineNo: number): number | null {
  for (let n = beforeLineNo - 1; n >= 1; n--) {
    if (doc.line(n).text.trim() !== "") return doc.line(n).to
  }
  return null
}
// False means the target is the end of the doc, so the moved block needs a leading separator.
function hasContentAtOrAfter(doc: Text, offset: number): boolean {
  if (offset >= doc.length) return false
  for (let n = doc.lineAt(offset).number; n <= doc.lines; n++) {
    if (doc.line(n).text.trim() !== "") return true
  }
  return false
}

// Moves `src` before the block at `targetLineFrom` (doc.length = end). Null for a no-op.
export function computeBlockMove(
  doc: Text,
  src: BlockRange,
  targetLineFrom: number,
): { changes: ChangeSpec } | null {
  const SEP = "\n\n" // one blank line between blocks
  const blockContent = doc.sliceString(src.from, src.to) // bare block (no surrounding blanks)
  const srcLastLineNo = doc.lineAt(src.to).number
  const isLast = nextContentLineFrom(doc, srcLastLineNo) === null

  // Cut the block together with its separator.
  let cutFrom: number
  let cutTo: number
  if (!isLast) {
    cutFrom = src.from
    cutTo = nextContentLineFrom(doc, srcLastLineNo)!
  } else {
    cutFrom = prevContentLineTo(doc, doc.lineAt(src.from).number) ?? src.from
    cutTo = doc.length
  }
  // Dropping the block onto itself is a no-op.
  if (targetLineFrom >= cutFrom && targetLineFrom <= cutTo) return null

  // Insert with a trailing separator, or a leading one when appending.
  const append = !hasContentAtOrAfter(doc, targetLineFrom)
  const insertAt = append ? doc.length : targetLineFrom
  const insertText = append ? SEP + blockContent : blockContent + SEP

  const changes: ChangeSpec =
    insertAt <= cutFrom
      ? [{ from: insertAt, insert: insertText }, { from: cutFrom, to: cutTo, insert: "" }]
      : [{ from: cutFrom, to: cutTo, insert: "" }, { from: insertAt, insert: insertText }]
  return { changes }
}

// No keyboard move commands: vim users have dd and p. block-drag.ts is the only caller.
