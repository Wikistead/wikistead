import type { BlockContext, Line, MarkdownConfig } from "@lezer/markdown";
import { builtinBlock } from "./builtin-rules.js";

// Quotes and lists inside more blocks than this are plain text. Every line is matched against all the blocks
// around it, and what walks the tree goes one call deeper for each. markdown-it has the same limit.
export const MAX_BLOCK_DEPTH = 100;

function limited(name: string) {
  const builtin = builtinBlock(name);
  return {
    // The name of the built-in rule, which it replaces in place.
    name,
    parse(cx: BlockContext, line: Line): boolean | null {
      // Another item of an open list is no deeper than the first.
      const sibling = name !== "Blockquote" && cx.parentType().name === name;
      const depth = sibling ? cx.depth - 1 : cx.depth;
      return depth > MAX_BLOCK_DEPTH ? false : builtin(cx, line);
    },
  };
}

export const nestingLimitExtension: MarkdownConfig = {
  parseBlock: [limited("Blockquote"), limited("BulletList"), limited("OrderedList")],
};
