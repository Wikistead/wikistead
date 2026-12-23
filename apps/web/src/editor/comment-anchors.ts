import * as Y from "yjs";

// Inline comment anchors are base64 Yjs RelativePositions into the page Y.Text, opaque to the server.
// They follow edits, and a deleted range resolves to null (the comment is orphaned).
export interface EncodedAnchor {
  start: string;
  end: string;
}

const b64encode = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const b64decode = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// Anchor [from, to). assoc: start sticks to the next char (+1), end to the previous (-1), so text
// typed just inside the edges stays in the range.
export function createAnchor(ytext: Y.Text, from: number, to: number): EncodedAnchor {
  const start = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(ytext, from, 1));
  const end = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(ytext, to, -1));
  return { start: b64encode(start), end: b64encode(end) };
}

// Current range, or null once the anchored text is deleted.
export function resolveAnchor(doc: Y.Doc, anchor: EncodedAnchor): { from: number; to: number } | null {
  const absStart = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(b64decode(anchor.start)), doc);
  const absEnd = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(b64decode(anchor.end)), doc);
  if (!absStart || !absEnd) return null;
  const from = Math.min(absStart.index, absEnd.index);
  const to = Math.max(absStart.index, absEnd.index);
  if (to <= from) return null; // collapsed: the text is gone
  return { from, to };
}
