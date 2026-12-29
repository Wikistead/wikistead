import type { InlineContext, MarkdownConfig } from "@lezer/markdown";

// The parser matches the opening and closing marks of a paragraph by going through all it holds so far,
// again for each mark. Past this many parts, marks are plain text. Comments and code are still read as such.
export const MAX_INLINE_PARTS = 5_000;

const MARKS = new Set([..."*_~=[]!^"].map((c) => c.charCodeAt(0)));

export const markerLimitExtension: MarkdownConfig = {
  parseInline: [{
    name: "MarkerLimit",
    before: "Escape",
    parse(cx, next, pos) {
      if (!MARKS.has(next)) return -1;
      return (cx as InlineContext & { parts: unknown[] }).parts.length >= MAX_INLINE_PARTS ? pos + 1 : -1;
    },
  }],
};
