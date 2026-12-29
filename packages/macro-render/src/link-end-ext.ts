import type { InlineContext, MarkdownConfig } from "@lezer/markdown";
import { builtinInline } from "./builtin-rules.js";
import { mayGoThroughParts } from "./marker-limit-ext.js";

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

interface Delimiter { type: object; side: number }
type Context = Omit<InlineContext, "text"> & { parts: Array<Delimiter | null>; text: string };

// The parser does not export the types it gives to `[` and `![`. This asks its own rules for one of each.
function openingType(name: "Link" | "Image", text: string): object {
  let made: Delimiter | undefined;
  const cx = { char: (at: number) => text.charCodeAt(at), append: (part: Delimiter) => { made = part; return text.length; } };
  builtinInline(name)(cx as unknown as InlineContext, text.charCodeAt(0), 0);
  if (!made) throw new Error(`@lezer/markdown did not open a ${name}`);
  return made.type;
}
const LINK = openingType("Link", "["), IMAGE = openingType("Image", "![");

// The parts before this one hold no `[` that can still open a link.
const closedBefore = new WeakMap<object, number>();

// The parts before this one hold no opening bracket at all. Parts are only taken away from one on.
const noneBefore = new WeakMap<object, number>();

// The built-in rule goes through all parts of the paragraph for each link, to switch off every `[` before it.
// Here it gets only the parts from the opening bracket on, and each `[` is switched off once.
function endLink(cx: Context, next: number, start: number, text: string): number {
  const { parts } = cx;
  const none = noneBefore.get(cx) ?? 0;
  if (!mayGoThroughParts(cx as unknown as InlineContext, 0)) return -1;
  let open = parts.length - 1;
  while (open >= none && parts[open]?.type !== LINK && parts[open]?.type !== IMAGE) open--;
  mayGoThroughParts(cx as unknown as InlineContext, parts.length - open);
  if (open < none) { noneBefore.set(cx, parts.length); return -1; }
  const { type, side } = parts[open]!;
  if (type === IMAGE) openImages.set(cx, openImages.get(cx)! - 1);
  if (!side) { parts.splice(open, 1); return -1; } // switched off, which the built-in rule answers in the same way
  const own = parts.splice(open);
  const whole = cx.text;
  let end: number;
  cx.parts = own;
  cx.text = text;
  try { end = builtinLinkEnd(cx as unknown as InlineContext, next, start); } finally { cx.parts = parts; cx.text = whole; }
  for (const part of own) if (part) parts.push(part);
  let closed = Math.min(closedBefore.get(cx) ?? 0, open);
  if (end >= 0 && type === LINK) for (; closed < open; closed++) if (parts[closed]?.type === LINK) parts[closed]!.side = 0;
  closedBefore.set(cx, closed);
  return end;
}

// Images can hold images. The parser goes a few calls deeper for each, so past this many open ones `![` is text.
const MAX_OPEN_IMAGES = 100;
const openImages = new WeakMap<object, number>();
const builtinImage = builtinInline("Image");

export const linkEndExtension: MarkdownConfig = {
  parseInline: [{
    name: "Image",
    parse(cx, next, pos) {
      if (next !== 33 /* ! */ || cx.char(pos + 1) !== 91 /* [ */) return -1;
      const open = openImages.get(cx) ?? 0;
      if (open >= MAX_OPEN_IMAGES) return -1;
      openImages.set(cx, open + 1);
      return builtinImage(cx, next, pos);
    },
  }, {
    // The name of the built-in rule, which it replaces in place.
    name: "LinkEnd",
    parse(cx, next, start) {
      if (next !== 93 /* ] */) return -1;
      const whole = cx.char(start + 1) !== OPEN || !tooManyBrackets(cx, start + 2);
      return endLink(cx as unknown as Context, next, start, whole ? cx.text : cx.text.slice(0, start + 1 - cx.offset));
    },
  }],
};
