import { parser, type BlockContext, type InlineContext, type LeafBlock, type LeafBlockParser, type Line } from "@lezer/markdown";

export type InlineParse = (cx: InlineContext, next: number, pos: number) => number;
export type BlockParse = (cx: BlockContext, line: Line) => boolean | null;
export type LeafParse = (cx: BlockContext, leaf: LeafBlock) => LeafBlockParser | null;

const internals = parser as unknown as {
  inlineParsers: Array<InlineParse | undefined>; inlineNames: string[];
  blockParsers: Array<BlockParse | undefined>; leafBlockParsers: Array<LeafParse | undefined>; blockNames: string[];
};

function found<T>(rule: T | undefined, name: string): T {
  if (!rule) throw new Error(`@lezer/markdown has no built-in ${name} rule`);
  return rule;
}

// The parser's own rules, for an extension that wraps one. The version of @lezer/markdown is fixed, and a
// missing rule fails at start.
export const builtinInline = (name: string): InlineParse => found(internals.inlineParsers[internals.inlineNames.indexOf(name)], name);
export const builtinBlock = (name: string): BlockParse => found(internals.blockParsers[internals.blockNames.indexOf(name)], name);
export const builtinLeaf = (name: string): LeafParse => found(internals.leafBlockParsers[internals.blockNames.indexOf(name)], name);
