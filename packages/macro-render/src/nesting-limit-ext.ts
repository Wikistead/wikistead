import { parser, type BlockContext, type Line, type MarkdownConfig } from "@lezer/markdown";

// Quotes and lists inside more blocks than this are plain text. Every line is matched against all the blocks
// around it, and what walks the tree goes one call deeper for each. markdown-it has the same limit.
export const MAX_BLOCK_DEPTH = 100;

type BlockParse = (cx: BlockContext, line: Line) => boolean | null;
const internals = parser as unknown as { blockParsers: Array<BlockParse | undefined>; blockNames: string[] };

function limited(name: string) {
  const builtin = internals.blockParsers[internals.blockNames.indexOf(name)];
  if (!builtin) throw new Error(`@lezer/markdown has no built-in ${name} rule`);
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
