import type { InlineContext, MarkdownConfig } from "@lezer/markdown";

// Where some text comes last in the paragraph, looked up once for each paragraph.
const lastSeen = new WeakMap<InlineContext, Map<string, number>>();
function hasAfter(cx: InlineContext, text: string, pos: number): boolean {
  let last = lastSeen.get(cx);
  if (!last) lastSeen.set(cx, last = new Map());
  let at = last.get(text);
  if (at === undefined) last.set(text, at = cx.text.lastIndexOf(text));
  return at + cx.offset >= pos;
}

// The first space or `>` from `pos` on. Asked for growing positions, so it goes on from the last answer.
const nextStop = new WeakMap<InlineContext, number>();
function stopAfter(cx: InlineContext, pos: number): number {
  let at = nextStop.get(cx) ?? -1;
  if (at < pos) {
    for (at = pos; at < cx.end && !/[\s>]/.test(cx.slice(at, at + 1)); at++);
    nextStop.set(cx, at);
  }
  return at;
}

/** True for a `<` whose construct has no end, which the rules for tags would look for through all of the text. */
function neverEnds(cx: InlineContext, pos: number): boolean {
  if (!hasAfter(cx, ">", pos)) return true;
  const start = cx.slice(pos, pos + 9);
  if (start.startsWith("<!--")) return !hasAfter(cx, "-->", pos);
  if (start === "<![CDATA[") return !hasAfter(cx, "]]>", pos);
  if (start.startsWith("<?")) return !hasAfter(cx, "?>", pos);
  return /^<[a-z]/i.test(start) && /^<[a-z][-\w+.]+:/i.test(cx.slice(pos, stopAfter(cx, pos))) && cx.char(stopAfter(cx, pos)) !== 62 /* > */;
}

export const unendedHtmlExtension: MarkdownConfig = {
  parseInline: [{
    // Such a `<` is plain text, as it is when the parser's own rule finds no end.
    name: "UnendedHTML",
    before: "HTMLTag",
    parse: (cx, next, pos) => (next === 60 /* < */ && neverEnds(cx, pos) ? pos + 1 : -1),
  }],
};
