import type { InlineContext, MarkdownConfig } from "@lezer/markdown";
import { builtinInline } from "./builtin-inline.js";

// The parser's rule for the end of a link reads ahead as far as brackets stay open. Past this many open
// brackets there is no destination, as in cmark and markdown-it.
const MAX_OPEN_BRACKETS = 32;

const builtinLinkEnd = builtinInline("LinkEnd");
const BACKSLASH = 92, OPEN = 40, CLOSE = 41;
const isSpace = (ch: number) => ch === 32 || ch === 9 || ch === 10 || ch === 13;

/** Whether what follows `](` opens too many brackets, in its address or in a title in brackets. */
function tooManyBrackets(cx: InlineContext, start: number): boolean {
  let pos = cx.skipSpace(start);
  let open = 0;
  if (cx.char(pos) !== 60 /* < */) {
    for (; pos < cx.end && !isSpace(cx.char(pos)); pos++) {
      const ch = cx.char(pos);
      if (ch === BACKSLASH) { if (!isSpace(cx.char(pos + 1))) pos++; }
      else if (ch === OPEN && ++open > MAX_OPEN_BRACKETS) return true;
      else if (ch === CLOSE && --open < 0) return false;
    }
  } else {
    while (++pos < cx.end && cx.char(pos) !== 62 /* > */) if (cx.char(pos) === 60 || cx.char(pos) === 10) return false;
    pos++;
  }
  pos = cx.skipSpace(pos);
  if (cx.char(pos) !== OPEN) return false;
  open = 0;
  for (; pos < cx.end && cx.char(pos) !== CLOSE; pos++) {
    if (cx.char(pos) === BACKSLASH) pos++;
    else if (cx.char(pos) === OPEN && ++open > MAX_OPEN_BRACKETS) return true;
  }
  return false;
}

export const linkEndExtension: MarkdownConfig = {
  parseInline: [{
    // The name of the built-in rule, which it replaces in place.
    name: "LinkEnd",
    parse(cx, next, start) {
      if (next !== 93 /* ] */) return -1;
      if (cx.char(start + 1) !== OPEN || !tooManyBrackets(cx, start + 2)) return builtinLinkEnd(cx, next, start);
      // The same context with its text cut off after the `]`.
      return builtinLinkEnd(Object.create(cx, { text: { value: cx.text.slice(0, start + 1 - cx.offset) } }) as InlineContext, next, start);
    },
  }],
};
