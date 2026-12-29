import { parser, type InlineContext } from "@lezer/markdown";

export type InlineParse = (cx: InlineContext, next: number, pos: number) => number;

const internals = parser as unknown as { inlineParsers: Array<InlineParse | undefined>; inlineNames: string[] };

// One of the parser's own inline rules, for an extension that wraps it. The version of @lezer/markdown is
// fixed, and a missing rule fails at start.
export function builtinInline(name: string): InlineParse {
  const rule = internals.inlineParsers[internals.inlineNames.indexOf(name)];
  if (!rule) throw new Error(`@lezer/markdown has no built-in ${name} rule`);
  return rule;
}
